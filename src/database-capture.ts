import { canonical, sampleSeries, sha256 } from "./model.js";
import type { CaptureSink } from "./terminal-capture.js";

type DatabaseValue = string | number | bigint | boolean | Uint8Array | null;
export type DatabaseRow = Readonly<Record<string, DatabaseValue>>;

export type DatabaseCaptureOptions = {
  sink: CaptureSink;
  stepNo?: number;
  /** Explicit keys approved for evidence. Only the caller knows how to read each key. */
  keys: readonly string[];
  readRow(key: string): DatabaseRow | null | undefined | Promise<DatabaseRow | null | undefined>;
};

function encodeValue(value: unknown) {
  if (value instanceof Uint8Array) return ["bytes", Buffer.from(value).toString("base64")];
  if (value === null) return ["null", ""];
  switch (typeof value) {
    case "boolean":
    case "bigint":
    case "string":
      return [typeof value, String(value)];
    case "number":
      return ["number", Object.is(value, -0) ? "-0" : String(value)];
    default:
      throw new TypeError("Expected a scalar SQL value or byte array");
  }
}

function rowHash(row: DatabaseRow | null | undefined): string | null {
  if (row == null) return null;
  const fields = Object.fromEntries(Object.entries(row).map(([column, value]) => [column, encodeValue(value)]));
  return sha256(canonical(fields));
}

async function snapshot(options: DatabaseCaptureOptions, keys: readonly string[], phase: "before" | "after") {
  const { sink, stepNo } = options;
  const hashes = [];
  try {
    for (const key of keys) hashes.push({ key, hash: rowHash(await options.readRow(key)) });
    return hashes;
  } catch (error) {
    try {
      sink.enqueue({ kind: "event", stepNo, type: "anomaly",
        summary: JSON.stringify({ surface: "database", phase, outcome: "error" }) });
    } catch {
      // Preserve the original read error if recording also fails.
    }
    throw error;
  }
}

/** Bracket an operation with keyed read-back. The caller owns transaction isolation. */
export async function captureDatabase<T>(
  options: DatabaseCaptureOptions,
  operation: () => T | Promise<T>,
): Promise<T> {
  const { sink, stepNo, keys: suppliedKeys } = options;
  const keys = [...suppliedKeys];
  if (!keys.length || keys.some((key) => !key.trim() || Buffer.byteLength(key) > 256) ||
      new Set(keys).size !== keys.length) {
    throw new TypeError("Expected unique, nonempty database evidence keys of at most 256 UTF-8 bytes");
  }
  const before = await snapshot(options, keys, "before");
  const start = performance.now();
  let outcome: "ok" | "error" = "error";
  try {
    const result = await operation();
    outcome = "ok";
    return result;
  } finally {
    const durationMs = performance.now() - start;
    try {
      const after = await snapshot(options, keys, "after");
      for (const [index, { key, hash }] of after.entries()) {
        sink.enqueue({ kind: "event", stepNo, type: "state_delta", summary: JSON.stringify({
          surface: "database", key, beforeHash: before[index].hash, afterHash: hash, durationMs, outcome,
        }) });
      }
      sink.enqueue({ kind: "sample", stepNo, ...sampleSeries.database, value: durationMs });
    } catch (error) {
      if (outcome === "ok") throw error;
    }
  }
}
