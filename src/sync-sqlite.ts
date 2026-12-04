import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";
import { canonical } from "./model.js";
import {
  cursor, logEntrySchema, pageSize, proofSchema, publicationSchema, receiptSchema, snapshotEntrySchema, SyncError,
} from "./sync-protocol.js";
import type {
  Attachment, HubStore, LogPage, LogQuery, ObjectRef, Publication, Receipt, Scope, SnapshotPage, SnapshotQuery, SyncNote,
} from "./sync-protocol.js";

const schema = `
  CREATE TABLE IF NOT EXISTS hub_log (
    organization TEXT NOT NULL,
    project TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position > 0),
    kind TEXT NOT NULL CHECK (kind IN ('bundle', 'note')),
    id TEXT NOT NULL,
    accepted_at TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (organization, project, position),
    UNIQUE (organization, project, kind, id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS hub_object (
    organization TEXT NOT NULL,
    project TEXT NOT NULL,
    digest TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    first_reference INTEGER,
    PRIMARY KEY (organization, project, digest),
    FOREIGN KEY (organization, project, first_reference)
      REFERENCES hub_log (organization, project, position)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS hub_proof (
    organization TEXT NOT NULL,
    project TEXT NOT NULL,
    feature TEXT NOT NULL,
    position INTEGER NOT NULL,
    proof TEXT NOT NULL,
    PRIMARY KEY (organization, project, feature, position),
    FOREIGN KEY (organization, project, position)
      REFERENCES hub_log (organization, project, position)
  ) STRICT;
`;

function readReceipt(row: Record<string, SQLOutputValue>): Receipt {
  return receiptSchema.parse({ kind: row.kind, id: row.id, position: row.position, acceptedAt: row.accepted_at });
}

function checkCursor(position: number, head: number): void {
  if (!cursor.safeParse(position).success) throw new SyncError(400, "Invalid cursor");
  if (position > head) throw new SyncError(416, "Cursor is ahead of the log");
}

export class SqliteHubStore implements HubStore {
  private readonly db: DatabaseSync;

  constructor(directory: string) {
    const memory = directory === ":memory:";
    if (!memory) mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(memory ? directory : join(directory, "hub.sqlite"));
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
      const journal = this.db.prepare("PRAGMA journal_mode=WAL").get();
      if (journal?.journal_mode !== (memory ? "memory" : "wal")) throw new Error("Could not configure the hub journal");
      this.db.exec("PRAGMA synchronous=FULL");
      this.transaction(() => this.db.exec(schema));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  async currentPosition(scope: Scope): Promise<number> {
    return this.head(scope);
  }

  async missing({ organization, project }: Scope, objects: readonly ObjectRef[]): Promise<ObjectRef[]> {
    const lookup = this.db.prepare("SELECT bytes FROM hub_object WHERE organization=? AND project=? AND digest=?");
    return objects.filter(({ digest, bytes }) => lookup.get(organization, project, digest)?.bytes !== bytes);
  }

  async registerObject({ organization, project }: Scope, { digest, bytes }: ObjectRef): Promise<void> {
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO hub_object (organization, project, digest, bytes) VALUES (?, ?, ?, ?)
        ON CONFLICT (organization, project, digest) DO NOTHING
      `).run(organization, project, digest, bytes);
      const actual = this.db.prepare("SELECT bytes FROM hub_object WHERE organization=? AND project=? AND digest=?")
        .get(organization, project, digest);
      if (actual?.bytes !== bytes) throw new SyncError(409, "Object length conflicts with its registration");
    });
  }

  async canReadObject({ organization, project }: Scope, digest: string): Promise<boolean> {
    return this.db.prepare(`
      SELECT 1 FROM hub_object WHERE organization=? AND project=? AND digest=? AND first_reference IS NOT NULL
    `).get(organization, project, digest) !== undefined;
  }

  async commit(scope: Scope, publication: Publication): Promise<Receipt> {
    const { organization, project } = scope;
    return this.transaction(() => {
      const previous = this.accepted(scope, "bundle", publication.bundleId);
      if (previous) return readReceipt(previous);

      const lookup = this.db.prepare("SELECT bytes FROM hub_object WHERE organization=? AND project=? AND digest=?");
      const digests = new Set<string>();
      for (const { digest, bytes } of publication.attachments) {
        const registered = lookup.get(organization, project, digest);
        if (!registered) throw new SyncError(409, "A bundle object is not registered");
        if (registered.bytes !== bytes) throw new SyncError(409, "Object length conflicts with its registration");
        digests.add(digest);
      }

      const receipt = this.append(scope, "bundle", publication.bundleId, JSON.stringify(publication));
      const insert = this.db.prepare("INSERT INTO hub_proof (organization, project, feature, position, proof) VALUES (?, ?, ?, ?, ?)");
      for (const proof of publication.proofs) {
        insert.run(organization, project, proof.feature, receipt.position, JSON.stringify(proof));
      }
      const reference = this.db.prepare(`
        UPDATE hub_object SET first_reference=?
        WHERE organization=? AND project=? AND digest=? AND first_reference IS NULL
      `);
      for (const digest of digests) reference.run(receipt.position, organization, project, digest);
      return receipt;
    });
  }

  async appendNote(scope: Scope, note: SyncNote): Promise<Receipt> {
    const payload = canonical(note);
    return this.transaction(() => {
      const previous = this.accepted(scope, "note", note.noteId);
      if (!previous) return this.append(scope, "note", note.noteId, payload);
      if (previous.payload !== payload) throw new SyncError(409, "Note ID already has a different change");
      return readReceipt(previous);
    });
  }

  async pull(scope: Scope, { after, limit }: LogQuery): Promise<LogPage> {
    const head = this.head(scope);
    checkCursor(after, head);
    if (!pageSize.safeParse(limit).success) throw new SyncError(400, "Invalid page size");
    const entries = this.db.prepare(`
      SELECT kind, id, position, accepted_at, payload FROM hub_log
      WHERE organization=? AND project=? AND position>? ORDER BY position LIMIT ?
    `).all(scope.organization, scope.project, after, limit).map((row) => {
      const receipt = readReceipt(row);
      const payload: unknown = JSON.parse(String(row.payload));
      return logEntrySchema.parse(receipt.kind === "bundle"
        ? { kind: "bundle", receipt, publication: payload }
        : { kind: "note", receipt, note: payload });
    });
    return { entries, cursor: entries.at(-1)?.receipt.position ?? after, head };
  }

  async snapshot(scope: Scope, { at, after, limit }: SnapshotQuery): Promise<SnapshotPage> {
    const head = this.head(scope);
    const position = at === undefined ? head : at;
    checkCursor(position, head);
    if (!pageSize.safeParse(limit).success) throw new SyncError(400, "Invalid page size");
    if (after !== undefined && !proofSchema.shape.feature.safeParse(after).success) {
      throw new SyncError(400, "Invalid snapshot page anchor");
    }
    const { organization, project } = scope;
    const rows = this.db.prepare(`
      WITH latest AS (
        SELECT organization, project, feature, max(position) AS position FROM hub_proof
        WHERE organization=? AND project=? AND feature>? AND position<=?
        GROUP BY organization, project, feature ORDER BY feature LIMIT ?
      )
      SELECT p.feature, p.proof, l.kind, l.id, l.position, l.accepted_at FROM latest
      JOIN hub_proof AS p USING (organization, project, feature, position)
      JOIN hub_log AS l USING (organization, project, position)
      ORDER BY p.feature
    `).all(organization, project, after ?? "", position, limit + 1);
    const attachmentsFor = this.db.prepare(`
      SELECT json_extract(payload, '$.attachments') AS attachments FROM hub_log
      WHERE organization=? AND project=? AND position=?
    `);
    const byPosition = new Map<number, Attachment[]>();
    const entries = rows.slice(0, limit).map((row) => {
      const receipt = readReceipt(row);
      let attachments = byPosition.get(receipt.position);
      if (attachments === undefined) {
        const bundle = attachmentsFor.get(organization, project, receipt.position);
        attachments = publicationSchema.shape.attachments.parse(JSON.parse(String(bundle?.attachments)));
        byPosition.set(receipt.position, attachments);
      }
      return snapshotEntrySchema.parse({
        proof: JSON.parse(String(row.proof)),
        receipt,
        attachments: attachments.filter((item) => item.kind !== "frame" || item.feature === null || item.feature === row.feature),
      });
    });
    return { entries, cursor: position, next: rows.length > limit ? entries.at(-1)?.proof.feature ?? null : null };
  }

  private accepted({ organization, project }: Scope, kind: Receipt["kind"], id: string) {
    return this.db.prepare(`
      SELECT kind, id, position, accepted_at, payload FROM hub_log
      WHERE organization=? AND project=? AND kind=? AND id=?
    `).get(organization, project, kind, id);
  }

  private head({ organization, project }: Scope): number {
    return cursor.parse(this.db.prepare(`
      SELECT coalesce(max(position), 0) AS head FROM hub_log WHERE organization=? AND project=?
    `).get(organization, project)?.head);
  }

  private append(scope: Scope, kind: Receipt["kind"], id: string, payload: string): Receipt {
    const receipt = receiptSchema.parse({ kind, id, position: this.head(scope) + 1, acceptedAt: new Date().toISOString() });
    this.db.prepare(`
      INSERT INTO hub_log (organization, project, position, kind, id, accepted_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(scope.organization, scope.project, receipt.position, receipt.kind, receipt.id, receipt.acceptedAt, payload);
    return receipt;
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
