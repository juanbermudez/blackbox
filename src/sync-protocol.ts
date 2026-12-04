import { z } from "zod";
import { digest, featureId, id, resultState, surface, verdictState } from "./model.js";

export const cursor = z.number().int().nonnegative().safe();
export const pageSize = z.number().int().min(1).max(100);
export const defaultPageSize = 50;
export const chunkBytes = 1_048_576;
export const maxObjectBytes = 64_000_000;

export const scopeSchema = z.strictObject({ organization: id, project: id });
export type Scope = z.infer<typeof scopeSchema>;

const ms = z.number().nonnegative().finite();
const count = cursor;
const build = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const label = z.string().max(200);
const feature = featureId.max(400);

const step = z.strictObject({
  step: count.positive(), label, surface, result: resultState.nullable(), fromMs: ms, toMs: ms.nullable(),
});
const moment = z.strictObject({
  step: count.positive().nullable(), label, durationMs: ms, budgetMs: ms.nullable(),
  outcome: z.enum(["ok", "abandoned", "error"]),
  machine: z.strictObject({ load: ms.optional(), swapBytes: count.optional(), memoryPressure: count.optional(),
    thermal: z.enum(["nominal", "fair", "serious", "critical"]).optional() }),
});

export const proofSchema = z.strictObject({
  feature, proof: id, recipeDigest: digest, commit: build, dirty: z.boolean(), instance: id,
  run: id, runState: z.enum(["sealed", "incomplete"]), eventsLost: count,
  verdict: verdictState, prerequisite: label.nullable(), passed: count, steps: count, slowestFrameMs: ms.nullable(),
  frameBudgetMs: ms, errorCount: count, labels: z.array(step).max(10_000), moments: z.array(moment).max(1_000),
}).refine((proof) => proof.passed <= proof.steps && (proof.verdict !== "verified-live" || proof.runState === "sealed"),
  "Invalid proof counts or seal state");
export type PublishedProof = z.infer<typeof proofSchema>;

export const objectSchema = z.strictObject({ digest, bytes: count.max(maxObjectBytes) });
export type ObjectRef = z.infer<typeof objectSchema>;

const attachment = z.discriminatedUnion("kind", [
  objectSchema.extend({ kind: z.literal("events"), contentType: z.literal("application/json") }),
  objectSchema.extend({ kind: z.literal("transcript"), contentType: z.literal("application/x-asciicast") }),
  objectSchema.extend({ kind: z.literal("frame"), contentType: z.enum(["image/png", "image/jpeg", "image/webp"]),
    feature: feature.nullable(), atMs: ms, step: count.positive().nullable() }),
]);
export type Attachment = z.infer<typeof attachment>;

export const publicationSchema = z.strictObject({
  version: z.literal(1), bundleId: digest, proofs: z.array(proofSchema).max(1_000),
  attachments: z.array(attachment).max(10_000),
}).superRefine(({ proofs, attachments }, issue) => {
  if (new Set(proofs.map((proof) => proof.feature)).size !== proofs.length ||
      new Set(proofs.map((proof) => proof.proof)).size !== proofs.length) {
    issue.addIssue({ code: "custom", message: "A bundle must publish at most one verdict per feature and proof ID" });
  }
  const objects = new Map<string, number>();
  for (const object of attachments) {
    if (objects.has(object.digest) && objects.get(object.digest) !== object.bytes) {
      issue.addIssue({ code: "custom", message: "Conflicting lengths for an attachment" });
      break;
    }
    objects.set(object.digest, object.bytes);
  }
});
export type Publication = z.infer<typeof publicationSchema>;

export const noteSchema = z.strictObject({
  noteId: id,
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("feature"), id: feature }),
    z.strictObject({ kind: z.literal("run"), id: digest }),
    z.strictObject({ kind: z.literal("verdict"), id }),
  ]),
  change: z.discriminatedUnion("field", [
    z.strictObject({ field: z.enum(["triage", "label-add", "label-remove"]), value: label }),
    z.strictObject({ field: z.literal("comment"), value: z.string().max(2_000) }),
    z.strictObject({ field: z.literal("link"), value: z.url({ protocol: /^https$/u }).max(1_024) }),
    z.strictObject({ field: z.literal("pin"), value: z.boolean() }),
  ]),
});
export type SyncNote = z.infer<typeof noteSchema>;

export const receiptSchema = z.strictObject({ kind: z.enum(["bundle", "note"]), id, position: cursor.positive(),
  acceptedAt: z.iso.datetime() });
export type Receipt = z.infer<typeof receiptSchema>;

export const logEntrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("bundle"), receipt: receiptSchema, publication: publicationSchema }),
  z.strictObject({ kind: z.literal("note"), receipt: receiptSchema, note: noteSchema }),
]);
export const logPageSchema = z.strictObject({ entries: z.array(logEntrySchema).max(100), cursor, head: cursor });
export type LogPage = z.infer<typeof logPageSchema>;

export const snapshotEntrySchema = z.strictObject({ proof: proofSchema, receipt: receiptSchema,
  attachments: z.array(attachment).max(10_000) });
export const snapshotPageSchema = z.strictObject({
  entries: z.array(snapshotEntrySchema).max(100), cursor, next: feature.nullable(),
});
export type SnapshotPage = z.infer<typeof snapshotPageSchema>;
export type SnapshotEntry = z.infer<typeof snapshotEntrySchema>;

export type SnapshotQuery = { at?: number; after?: string; limit: number };
export type LogQuery = { after: number; limit: number };

export const syncPaths = {
  missing: "/v1/blobs/missing", blob: "/v1/blobs/", bundles: "/v1/bundles", notes: "/v1/notes",
  log: "/v1/log", snapshot: "/v1/snapshot", wake: "/v1/wake", identity: "/v1/identity",
} as const;

export class SyncError extends Error {
  constructor(public readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 416 | 422 | 429, message: string) {
    super(message);
  }
}

export interface HubStore {
  currentPosition(scope: Scope): Promise<number>;
  missing(scope: Scope, objects: readonly ObjectRef[]): Promise<ObjectRef[]>;
  registerObject(scope: Scope, object: ObjectRef): Promise<void>;
  canReadObject(scope: Scope, digest: string): Promise<boolean>;
  commit(scope: Scope, publication: Publication): Promise<Receipt>;
  appendNote(scope: Scope, note: SyncNote): Promise<Receipt>;
  pull(scope: Scope, query: LogQuery): Promise<LogPage>;
  snapshot(scope: Scope, query: SnapshotQuery): Promise<SnapshotPage>;
}
