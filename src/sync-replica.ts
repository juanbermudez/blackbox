import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { blobPath, putBlob, readBlob } from "./blobs.js";
import { Catalog } from "./catalog.js";
import { canonical, digest, featureId, id, sha256, wallNs } from "./model.js";
import type { ProofCard } from "./reader.js";
import { HubClient, hubUrl } from "./sync-client.js";
import { defaultPageSize, snapshotEntrySchema } from "./sync-protocol.js";
import type { LogPage, ObjectRef, Publication, Receipt, Scope, SnapshotEntry } from "./sync-protocol.js";

const remoteRow = z.object({ remote_id: id, url: z.string(), pulled_log_position: z.bigint() });
type Remote = z.infer<typeof remoteRow>;

export type PullResult = { position: number; snapshotProofs: number; entries: number };

export function syncedCard(entry: SnapshotEntry): ProofCard {
  const { labels: _labels, moments: _moments, recipeDigest: _recipe, ...proof } = entry.proof;
  return { ...proof, kind: "ProofCard", version: 1, bundle: entry.receipt.id, reason: "" };
}

export class SyncReplica extends Catalog {
  addRemote(name: string, url: string) {
    id.parse(name);
    const address = hubUrl(url).origin;
    this.transaction(() => {
      const existing = this.one("SELECT url FROM remote WHERE remote_id=?", name);
      if (existing && existing.url !== address) throw new Error("Choose a new remote name for a different hub URL");
      if (existing) return;
      this.write("INSERT INTO remote(remote_id, url, project, publish_policy) VALUES (?, ?, 'from-token', 'manual')", name, address);
      this.write(`INSERT INTO outbox(remote_id, kind, item_id, state, updated_ns)
        SELECT ?, 'bundle', manifest_digest, 'queued', ? FROM run WHERE manifest_digest IS NOT NULL`, name, wallNs());
    }, true);
  }

  remote(name?: string): Remote {
    const remote = this.findRemote(name);
    if (!remote) throw new Error(name ? `Unknown evidence remote: ${name}` : "Configure a remote with blackbox remote add");
    return remote;
  }

  bind(name: string, scope: Scope) {
    const identity = canonical(scope);
    this.transaction(() => {
      const row = this.one("SELECT project FROM remote WHERE remote_id=?", name);
      if (row?.project === "from-token") {
        this.write("UPDATE remote SET project=? WHERE remote_id=?", identity, name);
      } else if (row?.project !== identity) {
        throw new Error("This remote is bound to a different organizational project. Configure a new remote name.");
      }
    }, true);
  }

  private findRemote(name?: string) {
    if (!this.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sync_replica'")) return undefined;
    const remotes = name === undefined
      ? this.all("SELECT remote_id, url, pulled_log_position FROM remote ORDER BY remote_id LIMIT 2")
      : this.all("SELECT remote_id, url, pulled_log_position FROM remote WHERE remote_id=?", id.parse(name));
    if (remotes.length > 1) throw new Error("Select an evidence remote with --remote");
    return remotes.length ? remoteRow.parse(remotes[0]) : undefined;
  }

  private position(name: string) {
    const row = this.one(`SELECT pulled_log_position FROM remote JOIN sync_replica USING (remote_id)
      WHERE remote_id=?`, name);
    return row ? Number(row.pulled_log_position) : undefined;
  }

  private recordObjects(name: string, objects: readonly ObjectRef[]) {
    for (const { digest: hash, bytes } of objects) {
      const existing = this.one("SELECT bytes FROM sync_object WHERE remote_id=? AND digest=?", name, hash);
      if (existing && Number(existing.bytes) !== bytes) throw new Error("Conflicting object size in the sync log");
      if (!existing) this.write("INSERT INTO sync_object VALUES (?, ?, ?)", name, hash, bytes);
    }
  }

  private recordProof(name: string, entry: SnapshotEntry) {
    this.write(`INSERT INTO sync_proof(remote_id, proof_id, feature_id, position, entry_json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(remote_id, proof_id) DO UPDATE SET
        feature_id=excluded.feature_id, position=excluded.position, entry_json=excluded.entry_json`,
      name, entry.proof.proof, entry.proof.feature, entry.receipt.position, canonical(entry));
    this.recordObjects(name, entry.attachments);
  }

  private async seed(name: string, client: HubClient) {
    const latest: SnapshotEntry[] = [];
    let position: number | undefined;
    let after: string | undefined;
    for (;;) {
      const page = await client.snapshot({ at: position, after, limit: defaultPageSize });
      position ??= page.cursor;
      if (page.cursor !== position || (page.next !== null && (!page.entries.length || page.next !== page.entries.at(-1)?.proof.feature))) {
        throw new Error("Hub returned inconsistent snapshot pages");
      }
      for (const entry of page.entries) {
        if (entry.receipt.kind !== "bundle" || entry.receipt.position > position || (after !== undefined && entry.proof.feature <= after)) {
          throw new Error("Hub returned an invalid snapshot entry");
        }
        latest.push(entry);
        after = entry.proof.feature;
      }
      if (page.next === null) break;
    }
    return this.transaction(() => {
      if (this.position(name) !== undefined) return 0;
      for (const entry of latest) this.recordProof(name, entry);
      this.write("INSERT INTO sync_replica VALUES (?)", name);
      this.write("UPDATE remote SET pulled_log_position=? WHERE remote_id=?", position ?? 0, name);
      return latest.length;
    }, true);
  }

  private apply(name: string, after: number, page: LogPage) {
    if (page.cursor !== after + page.entries.length || page.cursor > page.head ||
        (page.entries.length === 0 && after < page.head)) throw new Error("Hub returned a gap in the sync log");
    return this.transaction(() => {
      if (this.position(name) !== after) return 0;
      for (const [index, entry] of page.entries.entries()) {
        if (entry.receipt.position !== after + index + 1 || entry.kind !== entry.receipt.kind) {
          throw new Error("Hub returned an out-of-order sync receipt");
        }
        if (entry.kind === "note") {
          if (entry.note.noteId !== entry.receipt.id) throw new Error("Hub returned a different note ID");
          this.write("INSERT INTO sync_note VALUES (?, ?, ?, ?)", name, entry.note.noteId, entry.receipt.position, canonical(entry));
        } else {
          const { publication, receipt } = entry;
          if (publication.bundleId !== receipt.id) throw new Error("Hub returned a different bundle ID");
          this.recordObjects(name, publication.attachments);
          for (const proof of publication.proofs) {
            const attachments = publication.attachments.filter((object) => object.kind !== "frame" ||
              object.feature === proof.feature || object.feature === null);
            this.recordProof(name, { proof, receipt, attachments });
          }
        }
      }
      this.write("UPDATE remote SET pulled_log_position=? WHERE remote_id=?", page.cursor, name);
      return page.entries.length;
    }, true);
  }

  async pull(name: string, client: HubClient): Promise<PullResult> {
    const snapshotProofs = this.position(name) === undefined ? await this.seed(name, client) : 0;
    let entries = 0;
    for (;;) {
      const after = this.position(name);
      if (after === undefined) throw new Error("Evidence replica has not been initialized");
      const page = await client.pull(after);
      entries += this.apply(name, after, page);
      if (page.cursor === page.head) return { position: this.position(name) ?? page.cursor, snapshotProofs, entries };
    }
  }

  lookup(target: string, remoteName?: string): SnapshotEntry | null {
    const remote = this.findRemote(remoteName);
    if (!remote) return null;
    const row = target.includes("#")
      ? this.one(`SELECT entry_json FROM sync_proof WHERE remote_id=? AND feature_id=?
        ORDER BY position DESC LIMIT 1`, remote.remote_id, featureId.parse(target))
      : this.one("SELECT entry_json FROM sync_proof WHERE remote_id=? AND proof_id=?", remote.remote_id, id.parse(target));
    return row ? snapshotEntrySchema.parse(JSON.parse(String(row.entry_json))) : null;
  }

  async fetchObject(name: string, hash: string, connect: () => Promise<HubClient>) {
    const item = this.one("SELECT bytes FROM sync_object WHERE remote_id=? AND digest=?", name, digest.parse(hash));
    if (!item) throw new Error("Pull the catalog before requesting this object");
    const path = blobPath(this.directory, hash);
    if (existsSync(path)) return { bytes: readBlob(this.directory, hash), cached: true };
    const bytes = await (await connect()).fetchObject(hash);
    if (bytes.length !== Number(item.bytes)) throw new Error("Downloaded object size does not match the catalog");
    putBlob(this.directory, hash, bytes);
    return { bytes, cached: false };
  }

  async publish(name: string, client: HubClient, publication: Publication, objects: ReadonlyMap<string, Uint8Array>) {
    const bundle = publication.bundleId;
    const projection = sha256(canonical(publication));
    const state = (value: "blobs-uploading" | "committing" | "accepted", receipt?: Receipt) => {
      this.write(`UPDATE outbox SET state=?, log_position=?, updated_ns=?
        WHERE remote_id=? AND kind='bundle' AND item_id=? AND (state!='accepted' OR ?='accepted')`,
      value, receipt?.position ?? null, wallNs(), name, bundle, value);
    };
    this.transaction(() => {
      const entry = this.one("SELECT scrub_report_digest FROM outbox WHERE remote_id=? AND kind='bundle' AND item_id=?", name, bundle);
      if (entry?.scrub_report_digest && entry.scrub_report_digest !== projection) {
        throw new Error("This bundle is already queued with a different publication. Reuse its original capture level.");
      }
      this.write(`INSERT INTO outbox(remote_id, kind, item_id, scrub_report_digest, state, updated_ns)
        VALUES (?, 'bundle', ?, ?, 'queued', ?) ON CONFLICT(remote_id, kind, item_id)
        DO UPDATE SET scrub_report_digest=excluded.scrub_report_digest`, name, bundle, projection, wallNs());
      state("blobs-uploading");
    }, true);
    const references = [...new Map(publication.attachments.map(({ digest: hash, bytes }) => [hash, { digest: hash, bytes }])).values()];
    for (const object of await client.missing(references)) {
      const data = objects.get(object.digest);
      if (!data) throw new Error("A scrubbed object is missing locally");
      await client.upload(object, data);
    }
    state("committing");
    const receipt = await client.commit(publication);
    if (receipt.kind !== "bundle" || receipt.id !== bundle) throw new Error("Hub returned a receipt for a different bundle");
    state("accepted", receipt);
    return receipt;
  }
}

export function readSyncedProof(directory: string, target: string, remote?: string) {
  if (!existsSync(join(directory, "evidence.db"))) return null;
  const replica = new SyncReplica(directory, true);
  try { return replica.lookup(target, remote); } finally { replica.close(); }
}
