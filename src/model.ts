import { createHash } from "node:crypto";
import { z } from "zod";

export const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const wallNs = () => BigInt(Date.now()) * 1_000_000n;
export const dayNs = 86_400_000_000_000n;

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    if (typeof item === "bigint") {
      const number = Number(item);
      return Number.isSafeInteger(number) ? number : item.toString();
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

export const limits = { eventBytes: 8_192, frameBytes: 2_000_000, videoBytes: 6_000_000, runBytes: 64_000_000, captureBytes: 1_024 } as const;
export const frameBudgetMs = 50;
export const sampleSeries = {
  frame: { seriesId: 1, unit: "frame_ms" },
  terminal: { seriesId: 2, unit: "terminal_ms" },
  http: { seriesId: 3, unit: "http_ms" },
  database: { seriesId: 4, unit: "database_ms" },
} as const;
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/);
export const featureId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9./_-]*#[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
export const nonempty = z.string().trim().min(1);
export const captureLevel = z.enum(["verdict", "events", "frames"]);
export const keepReason = z.enum(["failed-check", "long-frame", "layout-shift", "console-error", "missed-budget"]);
export const surface = z.enum(["browser", "desktop", "ios", "cli", "http", "database"]);
export const verdictState = z.enum(["verified-live", "failed", "source-only", "blocked", "verified-unreachable", "skipped-not-verified"]);
export const linkKind = z.enum(["sentry-event", "sentry-replay", "pull-request", "commit", "issue", "thread", "other"]);
export const eventKind = z.enum(["assertion", "action", "console_error", "state_delta", "timing", "anomaly", "page_text", "transcript"]);
export const resultState = z.enum(["pass", "fail", "skip"]);

export const doctorCheck = z.object({ name: nonempty, status: z.enum(["pass", "warn", "fail"]), detail: z.string().optional() });
export const stamp = z.object({
  instanceId: nonempty,
  appVersion: nonempty,
  buildCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  worktreeDirty: z.boolean(),
  sourceFingerprint: nonempty,
  dataDirDigest: digest,
  doctor: z.object({
    healthy: z.boolean(),
    checks: z.array(doctorCheck).min(1),
  }).nullable(),
  os: z.record(z.string(), z.string()).default({}),
});

export const namedChecks = z.array(z.object({ id, label: nonempty })).default([]).superRefine((items, context) => {
  if (new Set(items.map((item) => item.id)).size !== items.length) context.addIssue({ code: "custom", message: "Duplicate check or entry-point id" });
});

export const testContext = z.object({
  environment: z.enum(["local", "staging", "prod"]),
  data: z.enum(["real", "seed", "fixture"]),
  mocked: z.array(nonempty).default([]),
});
export const expectationReview = z.object({ before: nonempty, after: nonempty, acceptedBy: nonempty.optional() });

export const feature = z.object({
  id: featureId,
  path: nonempty,
  fileDigest: digest,
  subfeature: id,
  title: nonempty,
  entryPoint: z.string(),
  recipe: z.array(z.string()),
  sourcePaths: z.array(z.string()),
  ways: namedChecks,
  outcome: nonempty.optional(),
  outcomeChecks: namedChecks,
});
export type Feature = z.infer<typeof feature>;
export const featureMap = z.array(feature).min(1).superRefine((features, context) => {
  const ids = new Set<string>();
  for (const item of features) {
    if (ids.has(item.id)) context.addIssue({ code: "custom", message: `Duplicate feature ${item.id}` });
    ids.add(item.id);
  }
});

export const startInput = z.object({
  runId: id,
  stamp,
  features: featureMap,
  skill: nonempty,
  agent: z.string().default("local"),
  captureLevel: captureLevel.default("events"),
  context: testContext.optional(),
});
export type StartInput = z.input<typeof startInput>;

const stepNo = z.number().int().positive();
export const elapsedMs = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER / 1_000_000);
const atMs = elapsedMs.optional();
const frameData = z.instanceof(Uint8Array);
const frameMediaType = z.enum(["image/png", "image/jpeg", "image/webp"]);
const captureSource = z.enum(["page text", "console output", "transcript", "command output"]);
export const capture = z.object({ source: captureSource, text: z.string(), truncated: z.boolean() });
export type Capture = z.infer<typeof capture>;

export function capped(value: string, bytes: number): string {
  return Buffer.from(value).subarray(0, bytes).toString("utf8").replace(/\uFFFD$/u, "");
}

export function captured(source: z.infer<typeof captureSource>, value: string): Capture {
  const text = capped(value, limits.captureBytes);
  return { source, text, truncated: text !== value };
}

export const entry = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("begin"), stepNo, atMs, featureId, recipeStepId: id, attempt: stepNo.default(1), surface, intent: nonempty, action: nonempty, expected: nonempty, way: id.optional(), check: id.optional() }),
  z.object({ kind: z.literal("accept-check"), stepNo, by: nonempty }),
  z.object({ kind: z.literal("observe"), stepNo, atMs, observed: nonempty, result: resultState }),
  z.object({ kind: z.literal("verdict"), featureId, state: verdictState, prerequisite: nonempty.optional(), reason: z.string().default(""), way: id.optional(), }),
  z.object({ kind: z.literal("event"), stepNo: stepNo.optional(), atMs, type: eventKind, capture: capture.optional(), summary: z.string().optional() }),
  z.object({ kind: z.literal("sample"), stepNo: stepNo.optional(), atMs, seriesId: stepNo, value: z.number().finite(), unit: nonempty }),
  z.object({ kind: z.literal("moment"), stepNo: stepNo.optional(), name: nonempty, durationMs: z.number().nonnegative(), budgetMs: z.number().nonnegative().optional(), outcome: z.enum(["ok", "abandoned", "error"]), machine: z.json(), tags: z.record(z.string(), z.string()).default({}) }),
  z.object({ kind: z.literal("link"), stepNo: stepNo.optional(), type: linkKind, externalId: nonempty, url: z.url().optional() }),
  z.object({ kind: z.literal("screenshot"), stepNo, atMs, data: frameData, mediaType: frameMediaType, phase: z.enum(["before", "after"]).optional() }),
  z.object({ kind: z.literal("video"), stepNo: stepNo.optional(), atMs, data: frameData, mediaType: z.enum(["video/webm", "video/mp4"]) }),
  z.object({ kind: z.literal("ring-frame"), stepNo: stepNo.optional(), atMs: elapsedMs, reason: keepReason, data: frameData, mediaType: frameMediaType }),
]);
export type Entry = z.input<typeof entry>;
export type CheckedEntry = z.output<typeof entry>;
