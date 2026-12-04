import { createPublicKey, verify } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { blobPath } from "./blobs.js";
import { manifestFor } from "./bundle.js";
import { Catalog } from "./catalog.js";
import { canonical, captureLevel, digest, eventKind, frameBudgetMs, id, limits, sampleSeries, sha256 } from "./model.js";
import { chunkBytes, maxObjectBytes, publicationSchema } from "./sync-protocol.js";
import type { Attachment, Publication, PublishedProof } from "./sync-protocol.js";

type Level = z.infer<typeof captureLevel>;
type Report = {
  level: Level;
  proofCount: number;
  objectCount: number;
  objectBytes: number;
  redactions: number;
  omitted: string[];
  rawFrameCount: number;
  frameWarning?: string;
};

export type PreparedPublication = { publication: Publication; objects: Map<string, Uint8Array>; report: Report };

const mediaType = z.enum(["image/png", "image/jpeg", "image/webp"]);
const runState = z.enum(["sealed", "incomplete"]);
const signature = z.string().regex(/^[a-zA-Z0-9+/]{86}==$/u);
const sampleUnits = new Set<string>(Object.values(sampleSeries).map(({ unit }) => unit));
const maxCatalogBytes = 4 * chunkBytes;
const nonnegative = z.number().nonnegative();
const count = z.number().int().nonnegative();
const optionalMetric = nonnegative.optional().catch(undefined);

const stepLabel = /^[a-z0-9]+(?:[ _-][a-z0-9]+)*$/iu;
const momentLabel = /^[a-z0-9]+(?:[ ._-][a-z0-9]+)*$/iu;
const privateLabelWords = /(?:^|[ ._-])(?:authorization|bearer|cookies?|credentials?|password|passwd|secret|token|session[ _-]?id|api[ _-]?key|private|personal|ssn|social[ _-]?security|email|e[ _-]?mail|phone|address|hostname)(?:$|[ ._-])/iu;
const privateLabelShape = /\.(?:com|net|org|io|app|dev|local|internal|localhost)(?:$|[ ._-])|\d(?:[ ._-]?\d){5}|[a-z0-9]{25}/iu;
const sharedTextSecrets = [
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/gu,
  /\b(?:set-cookie|cookie|authorization)["']?\s*:\s*[^\r\n]+/giu,
  /\b(?:bearer|basic)\s+[a-z0-9+/_=.~-]+/giu,
  /\b[\w-]*(?:password|passwd|secret|token|cookie|credentials?|api[_ -]?key|session[_ -]?id)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/giu,
  /\b(?:sk[-_](?:(?:live|test|proj)[-_])?[a-z0-9_-]{8,}|(?:gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)\b/gu,
  /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/giu,
  /(?<!\w)(?:\+?1[ .-]?)?(?:\(\d{3}\)|\d{3})[ .-]?\d{3}[ .-]?\d{4}(?!\w)|\b\d{3}-\d{2}-\d{4}\b/gu,
  /(?:\/(?:Users|home|private|var|tmp)\/[^\s"'<>]+|[a-z]:\\Users\\[^\s"'<>]+)/giu,
];

export function redactSharedText(value: string): string {
  return sharedTextSecrets.reduce((text, pattern) => text.replace(pattern, "[redacted]"), value);
}

function scrubLabel(value: string, fallback: string, format: RegExp, report: Report) {
  if (value.length <= 200) {
    const label = value.trim().replace(/ +/gu, " ");
    if (format.test(label) && !privateLabelWords.test(label) && !privateLabelShape.test(label) && redactSharedText(label) === label) return label;
  }
  report.redactions++;
  return fallback;
}

const thermal = z.enum(["nominal", "fair", "serious", "critical"]).optional().catch(undefined);
const pressure = z.union([count, z.enum(["normal", "warn", "critical"])]).optional().catch(undefined);
const machineFields = z.object({
  load: optionalMetric, load1: optionalMetric,
  loadAverage: z.array(z.unknown()).optional().catch(undefined),
  swapBytes: count.optional().catch(undefined), swap: optionalMetric, swapUsedMb: optionalMetric,
  swapUsage: z.string().optional().catch(undefined), memoryPressure: pressure, thermal, thermalState: thermal,
});

function swapUsageBytes(value: string | undefined) {
  const match = /\bused\s*=\s*(\d+(?:\.\d+)?)([BKMGT])\b/iu.exec(value ?? "");
  if (match) return Number(match[1]) * 1024 ** "BKMGT".indexOf(match[2].toUpperCase());
}

function scrubMachine(json: string, report: Report): PublishedProof["moments"][number]["machine"] {
  const raw: unknown = JSON.parse(json);
  const parsed = machineFields.safeParse(raw);
  if (!parsed.success) {
    report.redactions++;
    return {};
  }
  const fields = parsed.data;
  const load = fields.load ?? fields.load1 ?? optionalMetric.parse(fields.loadAverage?.[0]);
  const swap = fields.swapBytes ?? (fields.swapUsedMb === undefined ? undefined : fields.swapUsedMb * 1024 ** 2) ??
    (fields.swap === undefined ? undefined : fields.swap * 1024 ** 3) ?? swapUsageBytes(fields.swapUsage);
  const swapBytes = count.optional().catch(undefined).parse(swap === undefined ? undefined : Math.round(swap));
  const memoryPressure = typeof fields.memoryPressure === "string"
    ? { normal: 0, warn: 1, critical: 2 }[fields.memoryPressure] : fields.memoryPressure;
  const thermalState = fields.thermal ?? fields.thermalState;
  const metrics = {
    ...(load === undefined ? {} : { load }),
    ...(swapBytes === undefined ? {} : { swapBytes }),
    ...(memoryPressure === undefined ? {} : { memoryPressure }),
    ...(thermalState === undefined ? {} : { thermal: thermalState }),
  };
  if (canonical(raw) !== canonical(metrics)) report.redactions++;
  return metrics;
}

const stepNumber = z.bigint().transform(Number).pipe(count.positive());
const ms = z.bigint().transform((value) => Number(value) / 1_000_000).pipe(nonnegative);
const byteCount = z.bigint().transform(Number).pipe(count);

const signedRun = z.object({
  run_key: z.bigint(), run_id: id, ended_wall_ns: z.bigint(), status: runState,
  manifest_digest: digest, signature, instance_id: z.string(), device_id: digest,
  events_lost: byteCount, build_commit: z.string(), worktree_dirty: z.bigint().transform((value) => value === 1n),
});

function verifyBundle(db: Catalog, run: z.infer<typeof signedRun>) {
  try {
    const manifest = manifestFor(db, run.run_id);
    const bytes = Buffer.from(canonical(manifest));
    const key = createPublicKey(manifest.devicePublicKey);
    if (manifest.runId === run.run_id && sha256(bytes) === run.manifest_digest &&
        sha256(manifest.devicePublicKey) === manifest.deviceId && key.asymmetricKeyType === "ed25519" &&
        verify(null, bytes, key, Buffer.from(run.signature, "base64"))) return run.manifest_digest;
  } catch {
    // Local verification errors can include paths or signed row values.
  }
  throw new Error("Invalid stored evidence bundle signature or manifest");
}

function scrubProofs(db: Catalog, run: z.infer<typeof signedRun>, report: Report) {
  const latest = db.all(`WITH ranked AS (
    SELECT feature_id, verdict_id, state, prerequisite, row_number() OVER (
      PARTITION BY feature_id ORDER BY created_ns DESC, verdict_id DESC) AS rank
    FROM verdict WHERE run_key=?
  ) SELECT feature_id, verdict_id, state, prerequisite, recipe_digest
    FROM ranked JOIN feature_ref USING (feature_id) WHERE rank=1 AND run_key=? ORDER BY feature_id LIMIT 1001`,
  run.run_key, run.run_key);
  if (latest.length > 1000) throw new Error("Publication exceeds the proof limit");
  const instance = sha256(canonical([run.device_id, run.instance_id]));
  const runLabel = redactSharedText(run.run_id) === run.run_id
    ? run.run_id : `run-${sha256(canonical([run.device_id, run.run_id]))}`;
  if (runLabel !== run.run_id) report.redactions++;

  return latest.map((verdict) => {
    const scope = [run.run_key, verdict.feature_id];
    const steps = db.all(`SELECT step_no, intent, surface, result, started_mono_ns, ended_mono_ns
      FROM step WHERE run_key=? AND feature_id=? ORDER BY step_no LIMIT 10001`, ...scope);
    const moments = db.all(`SELECT m.step_no, m.name, m.duration_ms, m.budget_ms, m.outcome, m.machine_json
      FROM moment m LEFT JOIN step s USING (run_key,step_no)
      WHERE m.run_key=? AND (m.step_no IS NULL OR s.feature_id=?) ORDER BY m.moment_no LIMIT 1001`, ...scope);
    if (steps.length > 10000 || moments.length > 1000) throw new Error("Publication exceeds the timeline limit");
    const measurements = db.one(`SELECT
      (SELECT max(a.value) FROM sample a LEFT JOIN step s USING (run_key,step_no)
        WHERE a.run_key=? AND (a.step_no IS NULL OR s.feature_id=?) AND a.unit='frame_ms' AND a.value>=0) AS slowest_frame,
      (SELECT count(*) FROM event e LEFT JOIN step s USING (run_key,step_no)
        WHERE e.run_key=? AND (e.step_no IS NULL OR s.feature_id=?) AND e.kind='console_error') AS error_count`, ...scope, ...scope);
    if (verdict.prerequisite !== null) report.redactions++;
    return {
      feature: verdict.feature_id, proof: verdict.verdict_id, recipeDigest: verdict.recipe_digest,
      run: runLabel, runState: run.status, eventsLost: run.events_lost, commit: run.build_commit, dirty: run.worktree_dirty, instance,
      verdict: verdict.state === "verified-live" && run.status === "incomplete" ? "skipped-not-verified" : verdict.state,
      prerequisite: verdict.prerequisite === null ? null : "Prerequisite recorded",
      passed: steps.filter(({ result }) => result === "pass").length, steps: steps.length,
      slowestFrameMs: measurements?.slowest_frame, frameBudgetMs, errorCount: byteCount.parse(measurements?.error_count),
      labels: steps.map((row) => {
        const step = stepNumber.parse(row.step_no);
        return { step, label: scrubLabel(String(row.intent), `Step ${step}`, stepLabel, report), surface: row.surface,
          result: row.result, fromMs: ms.parse(row.started_mono_ns), toMs: ms.nullable().parse(row.ended_mono_ns) };
      }),
      moments: moments.map((row) => ({ step: stepNumber.nullable().parse(row.step_no),
        label: scrubLabel(String(row.name), "Timing moment", momentLabel, report), durationMs: row.duration_ms,
        budgetMs: row.budget_ms, outcome: row.outcome, machine: scrubMachine(String(row.machine_json), report) })),
    };
  });
}

function scrubEvents(db: Catalog, key: bigint, report: Report): Uint8Array | null {
  const eventRows = db.db.prepare("SELECT seq, mono_ns, step_no, kind FROM event WHERE run_key=? ORDER BY seq");
  const sampleRows = db.db.prepare(`SELECT series_id, mono_ns, sample_no, step_no, value, unit FROM sample
    WHERE run_key=? ORDER BY mono_ns,series_id,sample_no`);
  eventRows.setReadBigInts(true);
  sampleRows.setReadBigInts(true);
  const chunks = ['{"version":1,"events":['];
  const separator = '],"samples":[';
  const suffix = "]}";
  let bytes = chunks[0].length + separator.length + suffix.length;
  let rowCount = 0;
  function append(row: unknown, first: boolean) {
    const json = (first ? "" : ",") + canonical(row);
    bytes += Buffer.byteLength(json);
    if (bytes > maxObjectBytes) throw new Error("Scrubbed events exceed the object size limit");
    chunks.push(json);
    rowCount++;
  }
  for (const row of eventRows.iterate(key)) {
    const kind = eventKind.safeParse(row.kind);
    report.redactions++;
    if (kind.success) append({ seq: stepNumber.parse(row.seq), atMs: ms.parse(row.mono_ns),
      step: stepNumber.nullable().parse(row.step_no), kind: kind.data }, rowCount === 0);
  }
  chunks.push(separator);
  const eventCount = rowCount;
  for (const row of sampleRows.iterate(key)) {
    const value = nonnegative.safeParse(row.value);
    if (typeof row.unit !== "string" || !sampleUnits.has(row.unit) || !value.success) {
      report.redactions++;
      continue;
    }
    append({ series: stepNumber.parse(row.series_id), sample: stepNumber.parse(row.sample_no), atMs: ms.parse(row.mono_ns),
      step: stepNumber.nullable().parse(row.step_no), value: value.data, unit: row.unit }, rowCount === eventCount);
  }
  return rowCount === 0 ? null : Buffer.from(chunks.join("") + suffix);
}

function readFrame(directory: string, hash: string, bytes: number) {
  try {
    const fd = openSync(blobPath(directory, hash), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (stat.isFile() && stat.size === bytes) {
        const data = Buffer.alloc(bytes + 1);
        let offset = 0;
        while (offset < data.length) {
          const n = readSync(fd, data, offset, data.length - offset, null);
          if (n === 0) break;
          offset += n;
        }
        const frame = data.subarray(0, bytes);
        if (offset === bytes && sha256(frame) === hash) return frame;
      }
    } finally { closeSync(fd); }
  } catch {
    // Never include the local file path in the error surfaced by publish.
  }
  throw new Error("A selected frame is missing or corrupt");
}

function scrubFrames(db: Catalog, key: bigint, attachments: Attachment[], objects: Map<string, Uint8Array>, report: Report) {
  const rows = db.all(`SELECT ref.digest, b.media_type, b.raw_bytes, b.stored_bytes, b.local_state,
      s.feature_id, ref.step_no, ref.mono_ns
    FROM blob_ref ref JOIN blob b USING (digest) LEFT JOIN step s USING (run_key,step_no)
    WHERE ref.run_key=? AND ref.role IN ('step-screenshot','ring-frame','crop') ORDER BY ref.ref_id LIMIT 10001`, key);
  if (rows.length + attachments.length > 10000) throw new Error("Publication exceeds the attachment limit");
  let frameBytes = 0;
  for (const row of rows) {
    const type = mediaType.safeParse(row.media_type);
    if (!type.success || row.mono_ns === null || row.local_state !== "present") {
      report.redactions++;
      if (!report.omitted.includes("unavailable or untyped frames")) report.omitted.push("unavailable or untyped frames");
      continue;
    }
    const bytes = byteCount.parse(row.stored_bytes);
    if (row.raw_bytes !== row.stored_bytes || bytes === 0 || bytes > limits.frameBytes) {
      throw new Error("A selected frame exceeds its byte limit or has invalid size metadata");
    }
    const hash = digest.parse(row.digest);
    if (!objects.has(hash)) {
      frameBytes += bytes;
      if (frameBytes > limits.runBytes) throw new Error("Selected frames exceed the run byte limit");
      objects.set(hash, readFrame(db.directory, hash, bytes));
    }
    const frame = publicationSchema.shape.attachments.element.safeParse({ kind: "frame", digest: hash, bytes,
      contentType: type.data, feature: row.feature_id, atMs: ms.parse(row.mono_ns), step: stepNumber.nullable().parse(row.step_no) });
    if (!frame.success) throw new Error("Invalid frame attachment metadata");
    attachments.push(frame.data);
    report.rawFrameCount++;
  }
}

export function preparePublication(options: {
  root: string; directory: string; run: string; level?: Level; allowRawFrames?: boolean;
}): PreparedPublication {
  const level = captureLevel.parse(options.level ?? "verdict");
  if (level === "frames" && options.allowRawFrames !== true) throw new Error("Frame publication requires --allow-raw-frames");
  const report: Report = { level, proofCount: 0, objectCount: 0, objectBytes: 0, redactions: 0, rawFrameCount: 0,
    omitted: ["original manifest and signature", "verdict reasons and prerequisite text", "step actions, expectations and observations",
      "doctor and environment details", "local paths and external links", "event bodies, summaries and captures",
      "transcript contents", "moment tags and free-form machine data", "non-frame blobs"] };
  const db = new Catalog(options.directory, true);
  try {
    db.db.exec("BEGIN");
    const row = signedRun.safeParse(db.one(`SELECT r.*, i.build_commit, i.worktree_dirty
      FROM run r JOIN instance_snapshot i USING (instance_id) WHERE run_id=?`, id.parse(options.run)));
    if (!row.success) throw new Error("Publication requires a locally sealed evidence bundle");
    const run = row.data;
    const bundleId = verifyBundle(db, run);
    const proofs = scrubProofs(db, run, report);
    const attachments: Attachment[] = [];
    const objects = new Map<string, Uint8Array>();
    if (level === "verdict") report.omitted.push("event and sample rows");
    else {
      const data = scrubEvents(db, run.run_key, report);
      if (data) {
        const hash = sha256(data);
        objects.set(hash, data);
        attachments.push({ kind: "events", contentType: "application/json", digest: hash, bytes: data.byteLength });
      }
    }
    if (level === "frames") {
      report.frameWarning = "Raw frame pixels and embedded image metadata cannot be scanned for sensitive content.";
      scrubFrames(db, run.run_key, attachments, objects, report);
    } else report.omitted.push("frame metadata and bytes");
    const parsed = publicationSchema.safeParse({ version: 1, bundleId, proofs, attachments });
    if (!parsed.success) throw new Error("Scrubbed evidence exceeds publication limits or has invalid metadata");
    if (Buffer.byteLength(JSON.stringify(parsed.data)) > maxCatalogBytes) throw new Error("Scrubbed catalog exceeds the publication size limit");
    report.proofCount = parsed.data.proofs.length;
    report.objectCount = objects.size;
    report.objectBytes = Array.from(objects.values()).reduce((total, bytes) => total + bytes.byteLength, 0);
    return { publication: parsed.data, objects, report };
  } finally { db.close(); }
}
