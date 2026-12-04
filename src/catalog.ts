import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import { shellArg, ToolError } from "./tool-errors.js";

export type Row = Record<string, SQLOutputValue>;

export const tables = {
  feature_ref: "feature_id",
  step: "step_no",
  event: "seq",
  sample: "series_id, mono_ns, sample_no",
  moment: "moment_no",
  blob_ref: "ref_id",
  verdict: "created_ns, verdict_id",
  evidence_link: "created_ns, link_id",
} as const;
export type RunTable = keyof typeof tables;

const schema = new URL("../schema.sql", import.meta.url);
const currentVersion = 4n;
const replicaSchema = `
  CREATE TABLE sync_replica (
    remote_id TEXT PRIMARY KEY REFERENCES remote(remote_id)
  ) STRICT;
  CREATE TABLE sync_proof (
    remote_id TEXT NOT NULL REFERENCES remote(remote_id),
    proof_id TEXT NOT NULL,
    feature_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    entry_json TEXT NOT NULL CHECK (json_valid(entry_json)),
    PRIMARY KEY (remote_id, proof_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX sync_proof_feature ON sync_proof (remote_id, feature_id, position DESC);
  CREATE TABLE sync_object (
    remote_id TEXT NOT NULL REFERENCES remote(remote_id),
    digest TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (remote_id, digest)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE sync_note (
    remote_id TEXT NOT NULL REFERENCES remote(remote_id),
    note_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    entry_json TEXT NOT NULL CHECK (json_valid(entry_json)),
    PRIMARY KEY (remote_id, note_id)
  ) STRICT, WITHOUT ROWID;
`;

export class Catalog {
  readonly directory: string;
  readonly db: DatabaseSync;

  constructor(directory: string, readOnly = false) {
    this.directory = resolve(directory);
    if (!readOnly) mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(this.directory, "evidence.db"), { readOnly });
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
      const version = String(this.one("SELECT sqlite_version() v")?.v).split(".").map(Number);
      if (version[0] < 3 || (version[0] === 3 && version[1] < 37)) throw new Error("SQLite 3.37 or newer is required");
      if (!readOnly) this.initialize();
      const catalogVersion = this.one("PRAGMA user_version")?.user_version;
      if (catalogVersion !== currentVersion && !(readOnly && (typeof catalogVersion === "bigint" && catalogVersion >= 1n && catalogVersion < currentVersion))) {
        throw new Error("Unsupported evidence database version");
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private initialize() {
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
    if (this.one("PRAGMA user_version")?.user_version === 1n) this.migrateRunIdentity();
    const version = this.one("PRAGMA user_version")?.user_version;
    if (version === 2n) {
      this.transaction(() => {
        if (this.one("PRAGMA user_version")?.user_version !== 2n) return;
        this.db.exec(replicaSchema);
        this.db.exec("PRAGMA user_version=3");
      }, true);
      this.migrateProofMetadata();
      return;
    }
    if (version === 3n) { this.migrateProofMetadata(); return; }
    if (version !== 0n) return;
    this.transaction(() => {
      if (this.one("PRAGMA user_version")?.user_version !== 0n) return;
      this.db.exec(readFileSync(schema, "utf8"));
      this.db.exec(replicaSchema);
      for (const table of Object.keys(tables)) {
        for (const action of ["INSERT", "UPDATE", "DELETE"]) {
          const rows = action === "UPDATE" ? ["OLD", "NEW"] : [action === "INSERT" ? "NEW" : "OLD"];
          const test = rows.map((row) => `EXISTS (SELECT 1 FROM run WHERE run_key = ${row}.run_key AND manifest_digest IS NOT NULL)`).join(" OR ");
          this.db.exec(`CREATE TRIGGER immutable_${table}_${action} BEFORE ${action} ON ${table}
            WHEN ${test} BEGIN SELECT RAISE(ABORT, 'sealed bundle is immutable'); END;`);
        }
      }
      this.db.exec(`PRAGMA user_version=${currentVersion}`);
    });
  }

  private migrateProofMetadata() {
    this.transaction(() => {
      if (this.one("PRAGMA user_version")?.user_version !== 3n) return;
      this.db.exec(`ALTER TABLE step ADD COLUMN entry_way TEXT;
        ALTER TABLE step ADD COLUMN outcome_check TEXT;
        ALTER TABLE step ADD COLUMN review_json TEXT CHECK (review_json IS NULL OR json_valid(review_json));
        ALTER TABLE verdict ADD COLUMN checks_json TEXT CHECK (checks_json IS NULL OR json_valid(checks_json));`);
      const table = this.one("SELECT sql FROM sqlite_schema WHERE type='table' AND name='blob_ref'")?.sql;
      const declaration = /^CREATE TABLE (?:"blob_ref"|blob_ref) \(/u;
      if (typeof table !== "string" || !declaration.test(table) || !table.includes("'step-screenshot', 'ring-frame'"))
        throw new Error("Unexpected blob reference table in evidence database version 3");
      const objects = this.all("SELECT sql FROM sqlite_schema WHERE tbl_name='blob_ref' AND type IN ('index','trigger') AND sql IS NOT NULL");
      this.db.exec(table.replace(declaration, "CREATE TABLE new_blob_ref (")
        .replace("'step-screenshot', 'ring-frame'", "'step-screenshot', 'step-before', 'ring-frame'"));
      this.db.exec("INSERT INTO new_blob_ref SELECT * FROM blob_ref; DROP TABLE blob_ref; ALTER TABLE new_blob_ref RENAME TO blob_ref");
      for (const object of objects) this.db.exec(String(object.sql));
      this.db.exec(`PRAGMA user_version=${currentVersion}`);
    }, true);
  }

  private migrateRunIdentity() {
    this.db.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON");
    try {
      this.transaction(() => {
        if (this.one("PRAGMA user_version")?.user_version !== 1n) return;
        const table = this.one("SELECT sql FROM sqlite_schema WHERE type='table' AND name='run'")?.sql;
        const sequenceConstraint = /,\s*UNIQUE \(device_id, device_seq\)(?=\s*\) STRICT$)/u;
        if (typeof table !== "string" || !table.startsWith("CREATE TABLE run (") || !sequenceConstraint.test(table)) {
          throw new Error("Unexpected run table in evidence database version 1");
        }
        const objects = this.all("SELECT sql FROM sqlite_schema WHERE tbl_name='run' AND type IN ('index','trigger') AND sql IS NOT NULL");
        this.db.exec(table.replace("CREATE TABLE run (", "CREATE TABLE new_run (").replace(sequenceConstraint, ""));
        this.db.exec("INSERT INTO new_run SELECT * FROM run; DROP TABLE run; ALTER TABLE new_run RENAME TO run");
        for (const object of objects) this.db.exec(String(object.sql));
        if (this.one("PRAGMA foreign_key_check")) throw new Error("Evidence database has a foreign key violation");
        this.db.exec("PRAGMA user_version=2");
      }, true);
    } finally {
      this.db.exec("PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON");
    }
  }

  close() { this.db.close(); }

  one(sql: string, ...args: SQLInputValue[]): Row | undefined {
    const statement = this.db.prepare(sql);
    statement.setReadBigInts(true);
    return statement.get(...args);
  }

  all(sql: string, ...args: SQLInputValue[]): Row[] {
    const statement = this.db.prepare(sql);
    statement.setReadBigInts(true);
    return statement.all(...args);
  }

  write(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }

  insert(table: RunTable | "run" | "instance_snapshot" | "device" | "blob", row: Record<string, SQLInputValue>) {
    const fields = Object.keys(row);
    if (fields.some((field) => !/^[a-z_]+$/u.test(field))) throw new Error("Invalid column");
    this.write(`INSERT INTO ${table} (${fields.join(",")}) VALUES (${fields.map(() => "?").join(",")})`, ...Object.values(row));
  }

  transaction<T>(write: () => T, durable = false): T {
    if (durable) this.db.exec("PRAGMA synchronous=FULL");
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = write();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      if (durable) this.db.exec("PRAGMA synchronous=NORMAL");
    }
  }

  run(runId?: string): Row {
    if (runId !== undefined) {
      const row = this.one("SELECT * FROM run WHERE run_id=?", runId);
      if (!row) throw new Error(`Unknown run: ${runId}`);
      return row;
    }
    const active = this.all("SELECT * FROM run WHERE manifest_digest IS NULL LIMIT 2");
    if (active.length === 0) throw new ToolError("No recording run is open", "blackbox run start --doctor STAMP.json");
    if (active.length > 1) throw new ToolError("Multiple runs are open", `export EVIDENCE_RUN=${shellArg(String(active[0].run_id))} or set it to the intended run ID`);
    return active[0];
  }
}
