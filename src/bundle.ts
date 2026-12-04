import { createPublicKey, sign, verify } from "node:crypto";
import { openSync, closeSync, fstatSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { putBlob, readBlob } from "./blobs.js";
import { tables } from "./catalog.js";
import type { Catalog, Row, RunTable } from "./catalog.js";
import { deviceKey } from "./device.js";
import { canonical, dayNs, digest, id, limits, sha256, wallNs } from "./model.js";

const sqlValue = z.union([z.string(), z.number().finite(), z.null()]);
const row = z.record(z.string(), sqlValue);
const bundleRows = z.object({
  run: row,
  instance: row,
  ...Object.fromEntries(Object.keys(tables).map((name) => [name, z.array(row)])),
}).catchall(z.array(row));
const blobMeta = z.object({ digest, media_type: z.string(), codec: z.literal("identity"), raw_bytes: z.number().int().nonnegative(), stored_bytes: z.number().int().nonnegative() });
const manifestShape = z.object({
  version: z.literal(1),
  runId: id,
  deviceId: digest,
  devicePublicKey: z.string().max(256),
  rowsDigest: digest,
  chainHead: digest.nullable(),
  blobs: z.array(blobMeta),
}).strict();
const envelopeShape = z.object({
  manifest: manifestShape,
  bundleId: digest,
  signature: z.string().regex(/^[a-zA-Z0-9+/]{86}==$/u),
  rows: bundleRows,
  blobs: z.record(digest, z.string()),
}).strict();

type Manifest = z.infer<typeof manifestShape>;

function omitLegacyNulls(row: Row) {
  for (const field of ["entry_way", "outcome_check", "review_json", "checks_json"]) {
    if (row[field] === null) delete row[field];
  }
  return row;
}

function rowsFor(db: Catalog, run: Row) {
  const { run_key: key, manifest_digest: _manifest, signature: _signature, ...portableRun } = run;
  const instance = db.one("SELECT * FROM instance_snapshot WHERE instance_id=?", run.instance_id);
  const evidence = Object.fromEntries(Object.entries(tables).map(([table, order]) => [
    table,
    db.all(`SELECT * FROM ${table} WHERE run_key=? ORDER BY ${order}`, key).map(({ run_key: _key, ...item }) => {
      if (table === "blob_ref") delete item.ref_id;
      return omitLegacyNulls(item);
    }),
  ]));
  return { run: portableRun, instance, ...evidence };
}

export function eventHash(event: Record<string, unknown>) {
  return sha256(canonical(event));
}

function assertChain(events: Record<string, unknown>[]) {
  let head: string | null = null;
  for (const [index, event] of events.entries()) {
    const { event_hash: hash, ...payload } = event;
    if (payload.prev_hash !== head || Number(payload.seq) !== index + 1 || eventHash(payload) !== hash) {
      throw new Error(`Invalid event chain at sequence ${index + 1}`);
    }
    head = digest.parse(hash);
  }
  return head;
}

function bundleData(db: Catalog, run: Row) {
  const rows = bundleRows.parse(JSON.parse(canonical(rowsFor(db, run))));
  const device = db.one("SELECT * FROM device WHERE device_id=?", run.device_id);
  const blobs = db.all(`SELECT digest, media_type, codec, raw_bytes, stored_bytes FROM blob
    WHERE digest IN (SELECT digest FROM blob_ref WHERE run_key=?) ORDER BY digest`, run.run_key);
  const manifest = manifestShape.parse({
    version: 1,
    runId: run.run_id,
    deviceId: run.device_id,
    devicePublicKey: device?.public_key,
    rowsDigest: sha256(canonical(rows)),
    chainHead: assertChain(rows.event),
    blobs: JSON.parse(canonical(blobs)),
  });
  return { manifest, bundleId: sha256(canonical(manifest)), rows };
}

export function stepsDigest(steps: Row[]) {
  return sha256(canonical(steps.map(({ run_key: _key, ...step }) => omitLegacyNulls(step))));
}

function queueBundle(db: Catalog, bundle: string) {
  db.write(`INSERT INTO outbox(remote_id, kind, item_id, state, updated_ns)
    SELECT remote_id, 'bundle', ?, 'queued', ? FROM remote WHERE true
    ON CONFLICT(remote_id, kind, item_id) DO NOTHING`, bundle, wallNs());
}

export function sealBundle(db: Catalog, runId: string, keyFile?: string) {
  return db.transaction(() => {
    const run = db.run(runId);
    if (run.manifest_digest !== null) return digest.parse(run.manifest_digest);
    const device = deviceKey(keyFile);
    if (run.device_id !== device.id) throw new Error("Run belongs to another signing device");
    const open = db.one("SELECT 1 FROM step WHERE run_key=? AND result IS NULL LIMIT 1", run.run_key);
    const pending = db.one(`SELECT 1 FROM step AS s WHERE s.run_key=? AND NOT EXISTS
      (SELECT 1 FROM verdict v WHERE v.run_key=s.run_key AND v.feature_id=s.feature_id) LIMIT 1`, run.run_key);
    const live = db.all(`SELECT feature_id, basis_digest FROM verdict v WHERE run_key=? AND state='verified-live'
      AND NOT EXISTS (SELECT 1 FROM verdict WHERE supersedes_verdict_id=v.verdict_id)`, run.run_key);
    const changed = live.some((v) => stepsDigest(db.all(
      "SELECT * FROM step WHERE run_key=? AND feature_id=? ORDER BY attempt_no, step_no", run.run_key, v.feature_id,
    )) !== v.basis_digest);
    const status = open || pending || changed || Number(run.events_lost) > 0 ? "incomplete" : "sealed";
    const failed = db.one("SELECT 1 FROM verdict WHERE run_key=? AND state='failed' LIMIT 1", run.run_key);
    const now = wallNs();
    db.write("UPDATE run SET status=?, ended_wall_ns=?, event_expires_ns=? WHERE run_key=?",
      status, now, now + (failed ? 90n : 30n) * dayNs, run.run_key);
    db.write("UPDATE blob_ref SET expires_ns=? WHERE run_key=?", now + (failed ? 90n : 7n) * dayNs, run.run_key);
    const evidence = bundleData(db, db.run(runId));
    for (const blob of evidence.manifest.blobs) readBlob(db.directory, blob.digest);
    const signature = sign(null, Buffer.from(canonical(evidence.manifest)), device.privateKey).toString("base64");
    db.write("UPDATE run SET manifest_digest=?, signature=? WHERE run_key=?", evidence.bundleId, signature, run.run_key);
    queueBundle(db, evidence.bundleId);
    return evidence.bundleId;
  }, true);
}

export function manifestFor(db: Catalog, runId: string): Manifest {
  return bundleData(db, db.run(runId)).manifest;
}

export function verifyBundle(db: Catalog, runId: string) {
  const run = db.run(runId);
  if (run.manifest_digest === null) throw new Error("Seal the run before checking integrity");
  const evidence = bundleData(db, run);
  if (evidence.bundleId !== run.manifest_digest) throw new Error("Stored manifest digest does not match its rows");
  const key = createPublicKey(evidence.manifest.devicePublicKey);
  if (key.asymmetricKeyType !== "ed25519" || sha256(evidence.manifest.devicePublicKey) !== evidence.manifest.deviceId
      || typeof run.signature !== "string"
      || !verify(null, Buffer.from(canonical(evidence.manifest)), key, Buffer.from(run.signature, "base64"))) {
    throw new Error("Invalid bundle signature");
  }
  for (const blob of evidence.manifest.blobs) readBlob(db.directory, blob.digest);
  return evidence.bundleId;
}

export function exportBundle(db: Catalog, runId: string, path: string) {
  const run = db.run(runId);
  if (run.manifest_digest === null) throw new Error("Seal the run before export");
  const evidence = bundleData(db, run);
  if (evidence.bundleId !== run.manifest_digest) throw new Error("Stored manifest digest does not match its rows");
  const blobs = Object.fromEntries(evidence.manifest.blobs.map(({ digest }) => [digest, readBlob(db.directory, digest).toString("base64")]));
  writeFileSync(path, canonical({ ...evidence, blobs, signature: run.signature }) + "\n", { flag: "wx", mode: 0o600, flush: true });
  return evidence.bundleId;
}

export function importBundle(db: Catalog, path: string) {
  const file = openSync(path, "r");
  let envelope: z.infer<typeof envelopeShape>;
  try {
    if (fstatSync(file).size > limits.runBytes * 3) throw new Error("Bundle exceeds the import size limit");
    envelope = envelopeShape.parse(JSON.parse(readFileSync(file, "utf8")));
  } finally { closeSync(file); }
  const { rows, manifest, bundleId, signature, blobs } = envelope;
  const bytes = Buffer.from(canonical(manifest));
  const key = createPublicKey(manifest.devicePublicKey);
  if (sha256(bytes) !== bundleId || sha256(manifest.devicePublicKey) !== manifest.deviceId ||
      key.asymmetricKeyType !== "ed25519" || !verify(null, bytes, key, Buffer.from(signature, "base64"))) {
    throw new Error("Invalid bundle signature or manifest digest");
  }
  if (sha256(canonical(rows)) !== manifest.rowsDigest || assertChain(rows.event) !== manifest.chainHead ||
      rows.run.run_id !== manifest.runId || rows.run.device_id !== manifest.deviceId ||
      !["sealed", "incomplete"].includes(String(rows.run.status)) || rows.run.ended_wall_ns == null) {
    throw new Error("Bundle rows do not match the manifest");
  }
  const referenced = new Set(rows.blob_ref.map((ref) => ref.digest));
  const contents = new Map<string, Buffer>();
  if (Object.keys(blobs).length !== manifest.blobs.length || referenced.size !== manifest.blobs.length) throw new Error("Unexpected blobs in bundle");
  for (const blob of manifest.blobs) {
    const data = Buffer.from(blobs[blob.digest] ?? "", "base64");
    if (!referenced.delete(blob.digest) || data.length !== blob.stored_bytes || data.length !== blob.raw_bytes || sha256(data) !== blob.digest) {
      throw new Error(`Invalid bundle blob: ${blob.digest}`);
    }
    contents.set(blob.digest, data);
  }
  return db.transaction(() => {
    if (db.one("SELECT 1 FROM run WHERE manifest_digest=?", bundleId)) {
      for (const [hash, data] of contents) putBlob(db.directory, hash, data);
      return bundleId;
    }
    if (db.one("SELECT 1 FROM run WHERE run_id=?", manifest.runId)) throw new Error(`Run id already exists: ${manifest.runId}`);
    const device = db.one("SELECT public_key FROM device WHERE device_id=?", manifest.deviceId);
    if (device && device.public_key !== manifest.devicePublicKey) throw new Error("Device key conflict");
    if (!device) db.insert("device", { device_id: manifest.deviceId, public_key: manifest.devicePublicKey, label: "imported", created_ns: String(rows.run.started_wall_ns) });
    const instance = db.one("SELECT * FROM instance_snapshot WHERE instance_id=?", rows.instance.instance_id);
    if (instance && canonical(instance) !== canonical(rows.instance)) throw new Error("Instance stamp conflict");
    if (!instance) db.insert("instance_snapshot", rows.instance);
    db.insert("run", { ...rows.run, manifest_digest: null, signature: null });
    const run = db.run(manifest.runId);
    for (const blob of manifest.blobs) {
      const existingBlob = db.one("SELECT digest, media_type, codec, raw_bytes, stored_bytes FROM blob WHERE digest=?", blob.digest);
      if (existingBlob && canonical(existingBlob) !== canonical(blob)) throw new Error(`Blob metadata conflict: ${blob.digest}`);
      if (!existingBlob) db.insert("blob", { ...blob, local_state: "present", created_ns: String(rows.run.started_wall_ns) });
      const data = contents.get(blob.digest);
      if (!data) throw new Error("Bundle blob missing");
      putBlob(db.directory, blob.digest, data);
    }
    for (const name of Object.keys(tables)) {
      const table = runTable(name);
      for (const item of rows[table]) db.insert(table, { ...item, run_key: run.run_key });
    }
    if (bundleData(db, run).bundleId !== bundleId) throw new Error("Imported rows changed during validation");
    db.write("UPDATE device SET next_seq=max(next_seq, ?) WHERE device_id=?", BigInt(String(run.device_seq)) + 1n, manifest.deviceId);
    db.write("UPDATE run SET manifest_digest=?, signature=? WHERE run_key=?", bundleId, signature, run.run_key);
    queueBundle(db, bundleId);
    return bundleId;
  }, true);
}

function runTable(value: string): RunTable {
  if (value === "feature_ref" || value === "step" || value === "event" || value === "sample" ||
      value === "moment" || value === "blob_ref" || value === "verdict" || value === "evidence_link") return value;
  throw new Error(`Unknown run table: ${value}`);
}
