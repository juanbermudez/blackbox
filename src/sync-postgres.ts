import { z } from "zod";
import { canonical, digest, id } from "./model.js";
import {
  cursor, logEntrySchema, objectSchema, pageSize, proofSchema, publicationSchema, receiptSchema, SyncError,
} from "./sync-protocol.js";
import type {
  Attachment, HubStore, LogPage, LogQuery, ObjectRef, Publication, Receipt, Scope, SnapshotEntry, SnapshotPage,
  SnapshotQuery, SyncNote,
} from "./sync-protocol.js";

type PgRow = Record<string, unknown>;

interface PgQueryable {
  query(sql: string, values?: unknown[]): Promise<{ rows: PgRow[] }>;
}

export interface PgClient extends PgQueryable {
  release(destroy?: boolean): void;
}

export interface PgPool extends PgQueryable {
  connect(): Promise<PgClient>;
}

export type BundleLogEntry = Extract<LogPage["entries"][number], { kind: "bundle" }>;

export const postgresMigrationSql = `
  CREATE TABLE IF NOT EXISTS hub_project (
    organization TEXT COLLATE "C" NOT NULL,
    project TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY (organization, project)
  );

  CREATE TABLE IF NOT EXISTS hub_log (
    organization TEXT COLLATE "C" NOT NULL,
    project TEXT COLLATE "C" NOT NULL,
    position BIGINT NOT NULL CHECK (position BETWEEN 1 AND 9007199254740991),
    kind TEXT COLLATE "C" NOT NULL CHECK (kind IN ('bundle', 'note')),
    id TEXT COLLATE "C" NOT NULL,
    accepted_at TEXT COLLATE "C" NOT NULL,
    payload TEXT NOT NULL,
    attachments TEXT,
    CHECK ((kind = 'bundle') = (attachments IS NOT NULL)),
    PRIMARY KEY (organization, project, position),
    UNIQUE (organization, project, kind, id),
    FOREIGN KEY (organization, project) REFERENCES hub_project (organization, project)
  );

  CREATE TABLE IF NOT EXISTS hub_object (
    organization TEXT COLLATE "C" NOT NULL,
    project TEXT COLLATE "C" NOT NULL,
    digest TEXT COLLATE "C" NOT NULL,
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    first_reference BIGINT,
    PRIMARY KEY (organization, project, digest),
    FOREIGN KEY (organization, project) REFERENCES hub_project (organization, project),
    FOREIGN KEY (organization, project, first_reference) REFERENCES hub_log (organization, project, position)
  );

  CREATE TABLE IF NOT EXISTS hub_proof (
    organization TEXT COLLATE "C" NOT NULL,
    project TEXT COLLATE "C" NOT NULL,
    feature TEXT COLLATE "C" NOT NULL,
    position BIGINT NOT NULL,
    proof_id TEXT COLLATE "C" NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (organization, project, feature, position),
    FOREIGN KEY (organization, project, position) REFERENCES hub_log (organization, project, position)
  );

  CREATE UNIQUE INDEX IF NOT EXISTS hub_proof_by_id ON hub_proof (organization, project, proof_id, position DESC);
`;

async function transaction<T>(pool: PgPool, work: (client: PgClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let destroy = true;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try {
      const result = await work(client);
      await client.query("COMMIT");
      destroy = false;
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
        destroy = false;
      } catch {
        // Release the broken connection while preserving the original failure.
      }
      throw error;
    }
  } finally {
    client.release(destroy);
  }
}

export async function migratePostgres(pool: PgPool): Promise<void> {
  await transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('agent-evidence hub migration', 0))");
    await client.query(postgresMigrationSql);
  });
}

/** Hosted object maintenance can share the same lock as all project mutations. */
export async function withPostgresProject<T>(
  pool: PgPool, { organization, project }: Scope, work: (client: PgClient) => Promise<T>,
): Promise<T> {
  return transaction(pool, async (client) => {
    await client.query(`
      INSERT INTO hub_project (organization, project) VALUES ($1, $2)
      ON CONFLICT (organization, project) DO NOTHING
    `, [organization, project]);
    await client.query(`
      SELECT 1 FROM hub_project WHERE organization=$1 AND project=$2 FOR UPDATE
    `, [organization, project]);
    return work(client);
  });
}

const positionText = z.string().regex(/^\d+$/u).transform(Number).pipe(cursor);
const logColumns = "kind, id, position::text AS position, accepted_at, payload, attachments";

function readReceipt(row: PgRow): Receipt {
  return receiptSchema.parse({
    kind: row.kind, id: row.id, position: positionText.parse(row.position), acceptedAt: row.accepted_at,
  });
}

function json(value: unknown): unknown {
  return JSON.parse(z.string().parse(value));
}

function readLogEntry(row: PgRow): LogPage["entries"][number] {
  const receipt = readReceipt(row);
  const payload = json(row.payload);
  const entry = logEntrySchema.parse(receipt.kind === "bundle"
    ? { kind: "bundle", receipt, publication: payload }
    : { kind: "note", receipt, note: payload });
  return entry.kind === "bundle"
    ? { ...entry, publication: { ...entry.publication, attachments: readAttachments(row.attachments) } }
    : entry;
}

function readAttachments(value: unknown): Attachment[] {
  return publicationSchema.shape.attachments.parse(json(value));
}

function snapshotEntry(row: PgRow, receipt: Receipt, attachments: Attachment[]): SnapshotEntry {
  const proof = proofSchema.parse(json(row.proof));
  return {
    proof, receipt,
    attachments: attachments.filter((item) => item.kind !== "frame" || item.feature === null || item.feature === proof.feature),
  };
}

function checkCursor(position: number, head: number): void {
  if (!cursor.safeParse(position).success) throw new SyncError(400, "Invalid cursor");
  if (position > head) throw new SyncError(416, "Cursor is ahead of the log");
}

async function head(db: PgQueryable, { organization, project }: Scope): Promise<number> {
  const { rows } = await db.query(`
    SELECT coalesce(max(position), 0)::text AS head FROM hub_log WHERE organization=$1 AND project=$2
  `, [organization, project]);
  return positionText.parse(rows[0]?.head);
}

async function registeredObjects(db: PgQueryable, { organization, project }: Scope, digests: string[]) {
  if (!digests.length) return new Map<string, number>();
  const { rows } = await db.query(`
    SELECT digest, bytes FROM hub_object WHERE organization=$1 AND project=$2 AND digest=ANY($3::text[])
  `, [organization, project, digests]);
  return new Map(rows.map((row) => {
    const { digest, bytes } = objectSchema.parse(row);
    return [digest, bytes];
  }));
}

async function accepted(db: PgQueryable, { organization, project }: Scope, kind: Receipt["kind"], itemId: string) {
  const { rows } = await db.query(`
    SELECT ${logColumns} FROM hub_log WHERE organization=$1 AND project=$2 AND kind=$3 AND id=$4
  `, [organization, project, kind, itemId]);
  return rows[0];
}

async function append(
  client: PgClient, scope: Scope,
  entry: { kind: "bundle"; publication: Publication } | { kind: "note"; id: string; payload: string },
): Promise<Receipt> {
  const { organization, project } = scope;
  const receipt = receiptSchema.parse({
    kind: entry.kind, id: entry.kind === "bundle" ? entry.publication.bundleId : entry.id,
    position: (await head(client, scope)) + 1, acceptedAt: new Date().toISOString(),
  });
  const payload = entry.kind === "bundle" ? JSON.stringify(entry.publication) : entry.payload;
  const attachments = entry.kind === "bundle" ? JSON.stringify(entry.publication.attachments) : null;
  await client.query(`
    INSERT INTO hub_log (organization, project, position, kind, id, accepted_at, payload, attachments)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `, [organization, project, receipt.position, receipt.kind, receipt.id, receipt.acceptedAt, payload, attachments]);
  return receipt;
}

export class PostgresHubStore implements HubStore {
  private readonly poolFor: (organization: string) => Promise<PgPool>;

  /** Resolve the provisioned pool from the exact organization in the authenticated scope. */
  constructor({ poolFor }: { poolFor: (organization: string) => Promise<PgPool> }) {
    this.poolFor = poolFor;
  }

  async currentPosition(scope: Scope): Promise<number> {
    return head(await this.poolFor(scope.organization), scope);
  }

  async missing(scope: Scope, objects: readonly ObjectRef[]): Promise<ObjectRef[]> {
    const pool = await this.poolFor(scope.organization);
    const registered = await registeredObjects(pool, scope, [...new Set(objects.map((object) => object.digest))]);
    return objects.filter(({ digest, bytes }) => registered.get(digest) !== bytes);
  }

  async registerObject(scope: Scope, { digest, bytes }: ObjectRef): Promise<void> {
    const { organization, project } = scope;
    const pool = await this.poolFor(organization);
    await withPostgresProject(pool, scope, async (client) => {
      await client.query(`
        INSERT INTO hub_object (organization, project, digest, bytes) VALUES ($1, $2, $3, $4)
        ON CONFLICT (organization, project, digest) DO NOTHING
      `, [organization, project, digest, bytes]);
      const registered = await registeredObjects(client, scope, [digest]);
      if (registered.get(digest) !== bytes) throw new SyncError(409, "Object length conflicts with its registration");
    });
  }

  async canReadObject({ organization, project }: Scope, digest: string): Promise<boolean> {
    const pool = await this.poolFor(organization);
    const { rows } = await pool.query(`
      SELECT 1 FROM hub_object WHERE organization=$1 AND project=$2 AND digest=$3 AND first_reference IS NOT NULL
    `, [organization, project, digest]);
    return rows.length > 0;
  }

  async commit(scope: Scope, publication: Publication): Promise<Receipt> {
    const { organization, project } = scope;
    const pool = await this.poolFor(organization);
    return withPostgresProject(pool, scope, async (client) => {
      const previous = await accepted(client, scope, "bundle", publication.bundleId);
      if (previous) return readReceipt(previous);

      const digests = [...new Set(publication.attachments.map((object) => object.digest))];
      const registered = await registeredObjects(client, scope, digests);
      for (const { digest, bytes } of publication.attachments) {
        const actual = registered.get(digest);
        if (actual === undefined) throw new SyncError(409, "A bundle object is not registered");
        if (actual !== bytes) throw new SyncError(409, "Object length conflicts with its registration");
      }

      const receipt = await append(client, scope, { kind: "bundle", publication });
      if (publication.proofs.length) {
        await client.query(`
          INSERT INTO hub_proof (organization, project, position, feature, proof_id, payload)
          SELECT $1, $2, $3, feature, proof_id, payload
          FROM unnest($4::text[], $5::text[], $6::text[]) AS proofs(feature, proof_id, payload)
        `, [organization, project, receipt.position, publication.proofs.map((proof) => proof.feature),
          publication.proofs.map((proof) => proof.proof), publication.proofs.map((proof) => JSON.stringify(proof))]);
      }
      if (digests.length) {
        await client.query(`
          UPDATE hub_object SET first_reference=$3
          WHERE organization=$1 AND project=$2 AND digest=ANY($4::text[]) AND first_reference IS NULL
        `, [organization, project, receipt.position, digests]);
      }
      return receipt;
    });
  }

  async appendNote(scope: Scope, note: SyncNote): Promise<Receipt> {
    const payload = canonical(note);
    const pool = await this.poolFor(scope.organization);
    return withPostgresProject(pool, scope, async (client) => {
      const previous = await accepted(client, scope, "note", note.noteId);
      if (!previous) return append(client, scope, { kind: "note", id: note.noteId, payload });
      if (previous.payload !== payload) throw new SyncError(409, "Note ID already has a different change");
      return readReceipt(previous);
    });
  }

  async pull(scope: Scope, { after, limit }: LogQuery): Promise<LogPage> {
    const pool = await this.poolFor(scope.organization);
    const position = await head(pool, scope);
    checkCursor(after, position);
    if (!pageSize.safeParse(limit).success) throw new SyncError(400, "Invalid page size");
    const { rows } = await pool.query(`
      SELECT ${logColumns} FROM hub_log
      WHERE organization=$1 AND project=$2 AND position>$3 AND position<=$4 ORDER BY hub_log.position LIMIT $5
    `, [scope.organization, scope.project, after, position, limit]);
    const entries = rows.map(readLogEntry);
    return { entries, cursor: entries.at(-1)?.receipt.position ?? after, head: position };
  }

  async snapshot(scope: Scope, { at, after, limit }: SnapshotQuery): Promise<SnapshotPage> {
    const { organization, project } = scope;
    const pool = await this.poolFor(organization);
    const current = await head(pool, scope);
    const position = at === undefined ? current : at;
    checkCursor(position, current);
    if (!pageSize.safeParse(limit).success) throw new SyncError(400, "Invalid page size");
    if (after !== undefined && !proofSchema.shape.feature.safeParse(after).success) {
      throw new SyncError(400, "Invalid snapshot page anchor");
    }

    const { rows } = await pool.query(`
      WITH latest AS (
        SELECT organization, project, feature, max(position) AS position FROM hub_proof
        WHERE organization=$1 AND project=$2 AND feature>$3 AND position<=$4
        GROUP BY organization, project, feature ORDER BY feature LIMIT $5
      )
      SELECT p.payload AS proof, l.kind, l.id, l.position::text AS position, l.accepted_at FROM latest
      JOIN hub_proof AS p USING (organization, project, feature, position)
      JOIN hub_log AS l USING (organization, project, position)
      ORDER BY p.feature
    `, [organization, project, after ?? "", position, limit + 1]);
    const page = rows.slice(0, limit).map((row) => ({ row, receipt: readReceipt(row) }));
    const positions = [...new Set(page.map(({ receipt }) => receipt.position))];
    const bundles = positions.length ? (await pool.query(`
      SELECT position::text AS position, attachments FROM hub_log
      WHERE organization=$1 AND project=$2 AND position=ANY($3::bigint[])
    `, [organization, project, positions])).rows : [];
    const attachments = new Map(bundles.map((bundle) => [
      positionText.parse(bundle.position), readAttachments(bundle.attachments),
    ]));
    const entries = page.map(({ row, receipt }) => {
      const items = attachments.get(receipt.position);
      if (!items) throw new Error("Snapshot proof has no bundle attachment metadata");
      return snapshotEntry(row, receipt, items);
    });
    return { entries, cursor: position, next: rows.length > limit ? entries.at(-1)?.proof.feature ?? null : null };
  }

  async readProof({ organization, project }: Scope, target: string): Promise<SnapshotEntry | null> {
    const byFeature = target.includes("#");
    const search = byFeature ? proofSchema.shape.feature.parse(target) : id.parse(target);
    const pool = await this.poolFor(organization);
    const { rows: [row] } = await pool.query(`
      SELECT p.payload AS proof, l.kind, l.id, l.position::text AS position, l.accepted_at, l.attachments
      FROM hub_proof AS p JOIN hub_log AS l USING (organization, project, position)
      WHERE p.organization=$1 AND p.project=$2 AND p.${byFeature ? "feature" : "proof_id"}=$3
      ORDER BY p.position DESC LIMIT 1
    `, [organization, project, search]);
    return row ? snapshotEntry(row, readReceipt(row), readAttachments(row.attachments)) : null;
  }

  async readBundle(scope: Scope, bundleId: string): Promise<BundleLogEntry | null> {
    const pool = await this.poolFor(scope.organization);
    const row = await accepted(pool, scope, "bundle", digest.parse(bundleId));
    if (!row) return null;
    const entry = readLogEntry(row);
    if (entry.kind !== "bundle") throw new Error("Bundle lookup returned a non-bundle entry");
    return entry;
  }
}
