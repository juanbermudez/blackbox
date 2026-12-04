import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { Catalog } from "./catalog.js";
import { fileDigest, loadFeatureMap } from "./feature-map.js";
import { canonical, capped, capture, captured, digest, elapsedMs, eventKind, expectationReview, featureId, frameBudgetMs, limits, namedChecks, testContext, verdictState } from "./model.js";
import type { Capture } from "./model.js";
import { coverage } from "./coverage.js";
import type { CoverageFeature } from "./coverage-shape.js";
import { frameIssue } from "./human.js";
import type { ProofIssue } from "./human.js";
import { shellArg, ToolError } from "./tool-errors.js";

const ns = z.union([z.bigint(), z.number().int()]).transform((value) => BigInt(value));
const textValue = (json: string) => z.string().parse(JSON.parse(json));
const cardRow = z.object({
  verdict_id: z.string(), feature_id: featureId, state: verdictState, run_id: z.string(),
  status: z.enum(["recording", "sealed", "incomplete"]), manifest_digest: digest.nullable(),
  events_lost: ns, build_commit: z.string(), worktree_dirty: ns, instance_id: z.string(),
  prerequisite: z.string().nullable(), reason_json: z.string(), passed: ns, steps: ns,
  slowest_frame: z.number().nullable(), error_count: ns,
  agent_json: z.string(),
});
const stepRow = z.object({
  step_no: ns, intent: z.string(), surface: z.string(), recipe_step_id: z.string(), attempt_no: ns,
  action_json: z.string(), expected_json: z.string(), observed_json: z.string().nullable(),
  review_json: z.string().nullish(), result: z.enum(["pass", "fail", "skip"]).nullable(), started_mono_ns: ns, ended_mono_ns: ns.nullable(),
});
const momentRow = z.object({
  name: z.string(), duration_ms: z.number(), budget_ms: z.number().nullable(), outcome: z.string(),
  machine_json: z.string(), step_no: ns.nullable(), tags_json: z.string(),
});
const machineMetrics = z.object({
  load: z.number().optional(),
  loadAverage: z.array(z.number()).optional(),
  swap: z.number().optional(),
  swapUsage: z.string().optional(),
});
const ms = (value: bigint) => Number(value) / 1_000_000;

function machineSummary(json: string) {
  const value = machineMetrics.safeParse(JSON.parse(json));
  if (!value.success) return undefined;
  const { load, loadAverage, swap, swapUsage } = value.data;
  const average = load ?? loadAverage?.[0];
  const swapped = swap === undefined ? /\bused = (\d+(?:\.\d+)?[KMGT])\b/u.exec(swapUsage ?? "")?.[1] : `${swap} GB`;
  return [average === undefined ? null : `load ${average}`, swapped ? `swap ${swapped}` : null].filter(Boolean).join(" · ") || undefined;
}

export type ProofCard = {
  kind: "ProofCard"; version: 1; feature: string; proof: string; run: string;
  verdict: z.infer<typeof verdictState>; runState: "recording" | "sealed" | "incomplete"; bundle: string | null;
  eventsLost: number; commit: string; dirty: boolean; instance: string;
  prerequisite: string | null; reason: string; passed: number; steps: number;
  slowestFrameMs: number | null; frameBudgetMs: number; errorCount: number;
  issues?: ProofIssue[]; issueCount?: number;
  context?: z.output<typeof testContext>;
  outcome?: string;
  outcomeChecks?: { id: string; label: string }[];
  coverage?: CoverageFeature;
};

export type Timeline = {
  kind: "Timeline"; version: 1; proof: ProofCard;
  steps: {
    step: number; recipeStep: string; attempt: number; surface: string; intent: string; action: string;
    review?: z.output<typeof expectationReview>; hasBefore?: boolean; expected: string; observed: string | null; result: "pass" | "fail" | "skip" | null; fromMs: number; toMs: number | null;
  }[];
  moments: { step: number | null; name: string; durationMs: number; budgetMs: number | null; outcome: string; machine: string; machineLine?: string; tags: string }[];
  links: { step: number | null; kind: string; id: string; url: string | null }[];
  video?: boolean;
  frameCount: number;
  frameBytes: number;
  samples: { atMs: number; frameMs: number }[];
  issues?: ProofIssue[];
  sessions?: { proof: string; date: string; verdict: string; issueCount?: number; sameBuild?: boolean }[];
  comparison?: StepComparison;
  comparisons?: StepComparison[];

};

/** Pairs a step with an earlier attempt. `beforeFromMs`/`beforeToMs` bound the earlier step so a view can show the same moment on both sides. */
type StepComparison = {
  proof: string; step: number; afterStep: number; before: string; after: string; phase?: "before";
  beforeFromMs?: number; beforeToMs?: number | null;
};

type FreshnessFeature = {
  feature: string;
  proof: string | null;
  commit: string | null;
  recipeChanged: boolean;
  changedFiles: string[];
  state: "fresh" | "stale" | "source" | "blocked" | "failed";
  prerequisite?: string;
};

export type FreshnessMap = {
  kind: "FreshnessMap"; version: 1; since: string | null;
  features: FreshnessFeature[];
};

export type EvidenceView = ProofCard | Timeline | FreshnessMap;

const cardSelect = `SELECT v.verdict_id, v.feature_id, v.state, r.run_id, r.status, r.manifest_digest, r.events_lost, r.agent_json,
  i.build_commit, i.worktree_dirty, i.instance_id, v.prerequisite, v.reason_json,
  (SELECT count(*) FROM step WHERE run_key=r.run_key AND feature_id=v.feature_id AND result='pass') AS passed,
  (SELECT count(*) FROM step WHERE run_key=r.run_key AND feature_id=v.feature_id) AS steps,
  (SELECT max(a.value) FROM sample a LEFT JOIN step s USING (run_key,step_no)
    WHERE a.run_key=r.run_key AND a.unit='frame_ms' AND (a.step_no IS NULL OR s.feature_id=v.feature_id)) AS slowest_frame,
  (SELECT count(*) FROM event e LEFT JOIN step s USING (run_key,step_no)
    WHERE e.run_key=r.run_key AND e.kind='console_error' AND (e.step_no IS NULL OR s.feature_id=v.feature_id)) AS error_count
  FROM verdict v JOIN run r USING (run_key) JOIN instance_snapshot i USING (instance_id)`;

function proofCard(input: unknown): ProofCard {
  const row = cardRow.parse(input);
  return {
    kind: "ProofCard", version: 1, proof: row.verdict_id, feature: row.feature_id, run: row.run_id, bundle: row.manifest_digest,
    verdict: row.state === "verified-live" && row.status !== "sealed" ? "skipped-not-verified" : row.state,
    runState: row.status, eventsLost: Number(row.events_lost), commit: row.build_commit, dirty: row.worktree_dirty === 1n,
    instance: row.instance_id, prerequisite: row.prerequisite, reason: textValue(row.reason_json),
    passed: Number(row.passed), steps: Number(row.steps),
    context: z.object({ context: testContext.optional() }).parse(JSON.parse(row.agent_json)).context,
    slowestFrameMs: row.slowest_frame, frameBudgetMs, errorCount: Number(row.error_count),
  };
}

type EventRow = { seq: number; ms: number; step: number | null; kind: string; summary: string | null; capture: (Capture & { trust: "untrusted" }) | null };
type SampleRow = { sample: number; ms: number; step: number | null; series: number; value: number; unit: string };
export type QueryResult = { proof: string; next: number | null } & (
  { kind: "events"; rows: EventRow[] } | { kind: "samples"; rows: SampleRow[] }
);

export const queryOptions = z.object({
  where: z.string().max(100).optional(),
  from: z.number().nonnegative().optional(),
  to: z.number().nonnegative().optional(),
  after: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(100).default(20),
});

function queryFilter(where: string | undefined) {
  if (!where) return { kind: "events", type: null } as const;
  const sample = /^frame_ms\s*(>=|<=|>|<|=)\s*(\d+(?:\.\d+)?)$/u.exec(where);
  if (sample) return { kind: "samples", operator: sample[1], value: Number(sample[2]) } as const;
  const event = /^kind\s*=\s*(\w+)$/u.exec(where);
  if (event) return { kind: "events", type: eventKind.parse(event[1]) } as const;
  throw new ToolError("Use a filter such as kind = assertion or frame_ms > 50", "use 'kind = assertion' or 'frame_ms > 50' as the filter");
}

export class EvidenceReader extends Catalog {
  readonly root: string;
  readonly hasCoverageColumns: boolean;

  constructor(options: { directory: string; root: string }) {
    super(options.directory, true);
    this.root = resolve(options.root);
    this.hasCoverageColumns = Number(this.one("PRAGMA user_version")?.user_version) >= 4;
  }

  status(featureOrProof: string): ProofCard | null {
    const row = featureOrProof.includes("#")
      ? this.one(`${cardSelect} WHERE v.feature_id=? AND r.manifest_digest IS NOT NULL
        ORDER BY v.created_ns DESC, v.verdict_id DESC LIMIT 1`, featureId.parse(featureOrProof))
      : this.one(`${cardSelect} WHERE v.verdict_id=? AND r.manifest_digest IS NOT NULL`, featureOrProof);
    if (!row) return null;
    const card = proofCard(row);
    const key = ns.parse(this.run(card.run).run_key);
    const issues = this.issues(card.feature, key);
    const source = this.one(`SELECT f.recipe_json,${this.hasCoverageColumns ? "v.checks_json" : "NULL AS checks_json"}
      FROM verdict v JOIN feature_ref f USING (run_key,feature_id) WHERE v.verdict_id=?`, card.proof);
    const recipe = z.object({ outcome: z.string().optional(), outcomeChecks: namedChecks })
      .parse(JSON.parse(String(source?.recipe_json)));
    const checks = source?.checks_json ? z.object({ passed: namedChecks }).parse(JSON.parse(String(source.checks_json))).passed : [];
    const outcome = card.verdict === "verified-live" && checks.length > 0 && checks.length === recipe.outcomeChecks.length ? recipe.outcome : undefined;
    return { ...card, issues: issues.slice(0, 3), issueCount: issues.length, outcome, outcomeChecks: checks.length ? checks : undefined };
  }

  private target(featureOrProof: string) {
    const card = this.status(featureOrProof);
    if (!card) throw new ToolError(`No sealed proof for ${featureOrProof}`, "blackbox coverage");
    const run = this.run(card.run);
    return { card, key: ns.parse(run.run_key) };
  }

  coverage(target?: string): CoverageFeature[] {
    const config = join(this.directory, "feature-map.json");
    let map: string | undefined;
    try {
      map = z.object({ map: z.string() }).parse(JSON.parse(readFileSync(config, "utf8"))).map;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return coverage(this, map ? loadFeatureMap(this.root, map) : [], target);
  }

  coverageRows(feature: string) {
    const knownWays = this.hasCoverageColumns
      ? `SELECT DISTINCT v.verdict_id, s.entry_way AS way, max(s.result <> 'pass' OR s.result IS NULL) OVER
          (PARTITION BY v.verdict_id, s.entry_way) AS failed_way FROM latest v
          JOIN step s USING (run_key,feature_id)
          WHERE NOT EXISTS (SELECT 1 FROM step next WHERE next.run_key=s.run_key AND next.feature_id=s.feature_id
            AND next.recipe_step_id=s.recipe_step_id AND next.entry_way IS s.entry_way AND next.attempt_no>s.attempt_no)
        UNION SELECT verdict_id,json_extract(checks_json,'$.way'),0 FROM latest
          WHERE json_extract(checks_json,'$.way') IS NOT NULL`
      : `SELECT verdict_id,NULL AS way,0 AS failed_way FROM latest`;
    return this.all(`WITH latest AS (
      SELECT v.*, r.status AS run_status, f.recipe_digest,f.feature_file_digest,f.recipe_json
      FROM verdict v JOIN run r USING (run_key) JOIN feature_ref f USING (run_key, feature_id)
      WHERE v.feature_id=? AND r.manifest_digest IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM verdict next WHERE next.supersedes_verdict_id=v.verdict_id)
    ), ways AS (${knownWays}) SELECT v.state,v.run_status,v.recipe_digest,v.feature_file_digest,v.recipe_json,
      w.way,w.failed_way FROM latest v JOIN ways w USING (verdict_id)
      ORDER BY v.created_ns DESC,v.verdict_id DESC,w.failed_way DESC`, feature).map((row) => ({
      way: row.way === null ? null : String(row.way), state: verdictState.parse(row.state), runStatus: String(row.run_status),
      recipe: String(row.recipe_digest), file: String(row.feature_file_digest), failedWay: Boolean(row.failed_way),
      sources: z.object({ sources: z.record(z.string(), digest.nullable()) }).parse(JSON.parse(String(row.recipe_json))).sources,
    }));
  }

  private issues(feature: string, key: bigint, onlyStep?: number): ProofIssue[] {
    const scope = `a.run_key=? AND (s.feature_id=? OR (a.step_no IS NULL AND ? IS NULL))
      AND (? IS NULL OR a.step_no=?)`;
    const args = [key, feature, onlyStep ?? null, onlyStep ?? null, onlyStep ?? null];
    const timing = this.all(`SELECT * FROM (
      SELECT a.step_no, a.mono_ns, a.value, row_number() OVER (
        PARTITION BY a.step_no ORDER BY a.value DESC, a.mono_ns, a.series_id, a.sample_no) AS rank
      FROM sample a LEFT JOIN step s USING (run_key,step_no)
      WHERE ${scope} AND a.unit='frame_ms' AND a.value>?
    ) WHERE rank=1 ORDER BY value DESC,mono_ns`, ...args, frameBudgetMs);
    const errors = this.all(`SELECT a.step_no, min(a.mono_ns) AS time, count(*) AS total
      FROM event a LEFT JOIN step s USING (run_key,step_no)
      WHERE ${scope} AND a.kind='console_error' GROUP BY a.step_no ORDER BY time`, ...args);
    const moments = this.all(`SELECT a.name,a.step_no,a.duration_ms,a.budget_ms,s.started_mono_ns
      FROM moment a LEFT JOIN step s USING (run_key,step_no)
      WHERE ${scope} AND a.duration_ms>a.budget_ms ORDER BY a.moment_no`, ...args);
    const failed = this.all(`SELECT a.* FROM step a JOIN step s USING (run_key,step_no)
      WHERE ${scope} AND a.result='fail' ORDER BY a.step_no`, ...args);
    const stepOf = (step: unknown) => step === null ? null : Number(ns.parse(step));
    const changed = this.hasCoverageColumns ? this.all(`SELECT a.* FROM step a JOIN step s USING (run_key,step_no)
      WHERE ${scope} AND a.review_json IS NOT NULL ORDER BY a.step_no`, ...args) : [];
    return [
      ...changed.map((value): ProofIssue => {
        const step = stepRow.parse(value);
        const review = expectationReview.parse(JSON.parse(step.review_json ?? "null"));
        return { kind: "changed-check", step: Number(step.step_no),
          atMs: ms(step.ended_mono_ns ?? step.started_mono_ns), title: step.result === "pass" ? "The check was changed before this passed" : "The check was changed",
          detail: `${review.before} → ${review.after} · ${review.acceptedBy ? "Change accepted" : "Needs review"}` };
      }),
      ...failed.map((value): ProofIssue => {
        const step = stepRow.parse(value);
        return { kind: "failed-step", step: Number(step.step_no),
          atMs: ms(step.ended_mono_ns ?? step.started_mono_ns), title: step.intent,
          detail: step.observed_json ? textValue(step.observed_json) : "The check failed" };
      }),
      ...timing.map((row) => frameIssue(z.number().parse(row.value), frameBudgetMs, stepOf(row.step_no), ms(ns.parse(row.mono_ns)))),
      ...moments.map((row): ProofIssue => ({ kind: "timing", step: stepOf(row.step_no),
        atMs: row.started_mono_ns === null ? null : ms(ns.parse(row.started_mono_ns)),
        title: String(row.name), detail: `${row.duration_ms} ms against a ${row.budget_ms} ms budget` })),
      ...errors.map((row): ProofIssue => ({ kind: "error", step: stepOf(row.step_no), atMs: ms(ns.parse(row.time)),
        title: Number(row.total) === 1 ? "Console error" : `${row.total} console errors`, detail: "" })),
    ];
  }

  private sessions(card: ProofCard, key: bigint) {
    const rows = this.all(`WITH history AS (
      SELECT v.verdict_id,v.run_key,v.state,r.status,r.started_wall_ns,i.source_fingerprint,i.worktree_dirty,i.build_commit,
        row_number() OVER (PARTITION BY v.run_key ORDER BY v.created_ns DESC,v.verdict_id DESC) AS rank
      FROM verdict v JOIN run r USING (run_key) JOIN instance_snapshot i USING (instance_id)
      WHERE v.feature_id=? AND r.manifest_digest IS NOT NULL
    ) SELECT * FROM history WHERE rank=1 OR verdict_id=?
      ORDER BY run_key=? DESC, started_wall_ns DESC, verdict_id=? DESC LIMIT 8`,
      card.feature, card.proof, key, card.proof);
    const opened = rows.find((row) => row.verdict_id === card.proof);
    const build = (row: Record<string, unknown>) => `${row.build_commit}:${row.worktree_dirty}:${row.source_fingerprint}`;
    return rows.filter((row) => row.run_key !== key || row.verdict_id === card.proof).map((row) => ({
      proof: String(row.verdict_id),
      ...(opened ? { sameBuild: build(row) === build(opened) } : {}),
      date: new Date(ms(ns.parse(row.started_wall_ns))).toISOString(),
      verdict: row.state === "verified-live" && row.status !== "sealed" ? "skipped-not-verified" : String(row.state),
      issueCount: row.run_key === key ? card.issueCount : this.issues(card.feature, ns.parse(row.run_key)).length,
    }));
  }

  private atOrAfter(since: string | null, commit: string) {
    if (!since || since === commit) return true;
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", since, commit], { cwd: this.root, stdio: "ignore" });
      return true;
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 1) return false;
      throw error;
    }
  }

  show(featureOrProof: string, number?: number): Timeline {
    const { card, key } = this.target(featureOrProof);
    const steps = this.all(`SELECT s.*, EXISTS(SELECT 1 FROM blob_ref b JOIN blob USING (digest)
        WHERE b.run_key=s.run_key AND b.step_no=s.step_no AND b.role='step-before' AND local_state='present') AS has_before
      FROM step s WHERE run_key=? AND feature_id=? AND (? IS NULL OR step_no=?) ORDER BY step_no`, key, card.feature, number ?? null, number ?? null).map((value) => {
      const row = stepRow.parse(value);
      return {
        step: Number(row.step_no), recipeStep: row.recipe_step_id, attempt: Number(row.attempt_no),
        review: row.review_json ? expectationReview.parse(JSON.parse(row.review_json)) : undefined,
        hasBefore: z.object({ has_before: ns }).parse(value).has_before > 0n,
        intent: row.intent, surface: row.surface, action: textValue(row.action_json),
        expected: textValue(row.expected_json), observed: row.observed_json === null ? null : textValue(row.observed_json),
        result: row.result, fromMs: ms(row.started_mono_ns), toMs: row.ended_mono_ns === null ? null : ms(row.ended_mono_ns),
      };
    });
    if (number !== undefined && !steps.length) throw new ToolError(`No step ${number} for ${card.feature}`, `blackbox show ${shellArg(card.feature)} --detail`);
    const filter = `WHERE run_key=? AND (step_no IN
      (SELECT step_no FROM step WHERE run_key=? AND feature_id=? AND (? IS NULL OR step_no=?))
      OR (step_no IS NULL AND ? IS NULL))`;
    const args = [key, key, card.feature, number ?? null, number ?? null, number ?? null];
    const moments = this.all(`SELECT * FROM moment ${filter} ORDER BY moment_no`, ...args).map((value) => {
      const row = momentRow.parse(value);
      return { name: row.name, step: row.step_no === null ? null : Number(row.step_no), durationMs: row.duration_ms,
        budgetMs: row.budget_ms, outcome: row.outcome, machine: row.machine_json, machineLine: machineSummary(row.machine_json), tags: row.tags_json };
    });
    const links = this.all(`SELECT * FROM evidence_link ${filter} ORDER BY created_ns, link_id`, ...args).map((row) => ({
      step: row.step_no === null ? null : Number(row.step_no), kind: String(row.kind), id: String(row.external_id), url: row.url === null ? null : String(row.url),
    }));
    const frames = this.one(`WITH frames AS (SELECT digest FROM blob_ref ${filter}
      AND role IN ('step-screenshot','step-before','ring-frame','crop'))
      SELECT (SELECT count(*) FROM frames) AS n, coalesce(sum(stored_bytes),0) AS bytes
      FROM blob WHERE digest IN (SELECT digest FROM frames)`, ...args);
    const samples = this.all(`WITH buckets AS (
      SELECT mono_ns, value, ntile(512) OVER (ORDER BY mono_ns,series_id,sample_no) AS bucket FROM sample
      ${filter} AND unit='frame_ms'
    ), peaks AS (
      SELECT mono_ns, value, bucket, row_number() OVER (PARTITION BY bucket ORDER BY value DESC,mono_ns) AS rank FROM buckets
    ) SELECT mono_ns, value FROM peaks WHERE rank=1 ORDER BY mono_ns,bucket`, ...args).map((row) => ({
      atMs: ms(ns.parse(row.mono_ns)), frameMs: z.number().parse(row.value),
    }));
    const issues = this.issues(card.feature, key, number);
    const represented = new Set(samples.map(({ atMs, frameMs }) => `${atMs}:${frameMs}`));
    for (const issue of issues) {
      if (issue.atMs === null || issue.frameMs === undefined) continue;
      const point = `${issue.atMs}:${issue.frameMs}`;
      if (represented.has(point)) continue;
      represented.add(point);
      samples.push({ atMs: issue.atMs, frameMs: issue.frameMs });
    }
    samples.sort((a, b) => a.atMs - b.atMs);
    const sessions = this.sessions(card, key);
    const selected = steps.find((step) => step.step === issues[0]?.step) ?? steps.at(-1);
    const prior = sessions.find((session) => session.proof !== card.proof);
    const earlierAttempts = this.all(`SELECT s.step_no AS current_step, (
        SELECT before.step_no FROM step before WHERE before.run_key=s.run_key AND before.feature_id=s.feature_id
        AND before.recipe_step_id=s.recipe_step_id AND before.attempt_no<s.attempt_no
        ORDER BY before.attempt_no DESC LIMIT 1) AS before_step
      FROM step s WHERE s.run_key=? AND s.feature_id=?`, key, card.feature);
    const attempts = new Map(earlierAttempts.map(({ current_step, before_step }) =>
      [Number(current_step), before_step == null ? null : Number(before_step)]));
    const previousSteps = prior ? this.all(`SELECT s.recipe_step_id,s.step_no,s.started_mono_ns,s.ended_mono_ns
      FROM step s JOIN verdict v USING (run_key,feature_id) WHERE v.verdict_id=? ORDER BY s.attempt_no`, prior.proof) : [];
    const window = (row: Record<string, unknown>) => ({
      beforeFromMs: ms(ns.parse(row.started_mono_ns)), beforeToMs: row.ended_mono_ns === null ? null : ms(ns.parse(row.ended_mono_ns)),
    });
    const previousByRecipe = new Map(previousSteps.map((row) => [String(row.recipe_step_id), { step: Number(row.step_no), ...window(row) }]));
    const comparisons = steps.flatMap((step): StepComparison[] => {
      const sameRun = attempts.get(step.step);
      const previous = previousByRecipe.get(step.recipeStep);
      if (sameRun) {
        const earlier = steps.find((item) => item.step === sameRun);
        return [{ proof: card.proof, step: sameRun, afterStep: step.step, before: "Earlier attempt", after: "Selected attempt",
          ...(earlier ? { beforeFromMs: earlier.fromMs, beforeToMs: earlier.toMs } : {}) }];
      }
      if (previous && prior) return [{ proof: prior.proof, step: previous.step, afterStep: step.step, before: "Earlier session",
        after: "Selected session", beforeFromMs: previous.beforeFromMs, beforeToMs: previous.beforeToMs }];
      return [];
    });
    const comparison = comparisons.find((item) => item.afterStep === selected?.step);
    const routes = this.coverage(card.feature)[0];
    return { kind: "Timeline", version: 1, proof: { ...card, coverage: routes }, steps, moments, links, issues, sessions, comparison, comparisons,
      video: this.recording(card.proof, number) !== null, frameCount: Number(frames?.n ?? 0), frameBytes: Number(frames?.bytes ?? 0), samples };
  }

  stale(since?: string, includeFresh = false): FreshnessMap {
    const from = since === undefined ? null : execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${since}^{commit}`], {
      cwd: this.root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const rows = this.all(`WITH ranked AS (
      SELECT v.feature_id, v.verdict_id, r.source_commit, f.feature_path, f.feature_file_digest, f.recipe_json,
        row_number() OVER (PARTITION BY v.feature_id ORDER BY v.created_ns DESC, v.verdict_id DESC) AS rank
      FROM verdict v JOIN run r USING (run_key) JOIN feature_ref f USING (run_key, feature_id)
      WHERE v.state='verified-live' AND r.status='sealed' AND r.manifest_digest IS NOT NULL)
      SELECT * FROM ranked WHERE rank=1 ORDER BY feature_id`);
    const features: FreshnessFeature[] = rows.flatMap((row) => {
      const feature = z.object({
        feature_id: featureId, verdict_id: z.string(), source_commit: z.string(),
        feature_path: z.string(), feature_file_digest: digest, recipe_json: z.string(),
      }).parse(row);
      if (!this.atOrAfter(from, feature.source_commit)) return [];
      const sources = z.object({ sources: z.record(z.string(), digest.nullable()) }).parse(JSON.parse(feature.recipe_json)).sources;
      const recipeChanged = fileDigest(this.root, feature.feature_path) !== feature.feature_file_digest;
      const changedFiles = Object.entries(sources).filter(([path, hash]) => fileDigest(this.root, path) !== hash).map(([path]) => path);
      if (!includeFresh && !recipeChanged && !changedFiles.length) return [];
      return [{ feature: feature.feature_id, proof: feature.verdict_id, commit: feature.source_commit,
        state: recipeChanged || changedFiles.length ? "stale" : "fresh",
        recipeChanged, changedFiles: [...(recipeChanged ? [feature.feature_path] : []), ...changedFiles] }];
    });
    return { kind: "FreshnessMap", version: 1, since: from, features };
  }

  freshness(since?: string): FreshnessMap {
    const live = this.stale(since, true);
    const prior = new Map(live.features.map((feature) => [feature.feature, feature]));
    const rows = this.all(`WITH latest AS (
      SELECT f.feature_id, v.verdict_id, v.state, v.prerequisite, r.source_commit,
        row_number() OVER (PARTITION BY f.feature_id ORDER BY v.created_ns DESC,r.ended_wall_ns DESC,r.run_key DESC,v.verdict_id DESC) AS rank
      FROM feature_ref f JOIN run r USING (run_key) LEFT JOIN verdict v USING (run_key,feature_id)
      WHERE r.manifest_digest IS NOT NULL
    ) SELECT * FROM latest WHERE rank=1 ORDER BY feature_id`);
    const features: FreshnessFeature[] = rows.flatMap((value) => {
      const row = z.object({ feature_id: featureId, source_commit: z.string(), verdict_id: z.string().nullable(),
        state: verdictState.nullable(), prerequisite: z.string().nullable() }).parse(value);
      const previous = prior.get(row.feature_id);
      if (!this.atOrAfter(live.since, row.source_commit)) return previous ? [previous] : [];
      if (previous && row.state === "verified-live") return [previous];
      const state = row.state === "failed" ? "failed"
        : row.state === "blocked" || row.state === "verified-unreachable" ? "blocked" : "source";
      return [{
        feature: row.feature_id, proof: row.verdict_id, commit: row.verdict_id === null ? null : row.source_commit,
        state, recipeChanged: previous?.recipeChanged ?? false, changedFiles: previous?.changedFiles ?? [],
        ...(row.prerequisite ? { prerequisite: row.prerequisite } : {}),
      }];
    });
    return { ...live, features };
  }

  query(featureOrProof: string, options: z.input<typeof queryOptions> = {}): QueryResult {
    const { card, key } = this.target(featureOrProof);
    const { where, from, to, after, limit } = queryOptions.parse(options);
    if (from !== undefined && to !== undefined && from > to) throw new Error("Time range must be in ascending order");
    const filter = queryFilter(where);
    const lower = from === undefined ? null : Math.ceil(from * 1_000_000);
    const upper = to === undefined ? null : Math.floor(to * 1_000_000);
    const scope = `a.run_key=? AND (a.step_no IS NULL OR s.feature_id=?)
      AND (? IS NULL OR a.mono_ns>=?) AND (? IS NULL OR a.mono_ns<=?)`;
    const args = [key, card.feature, lower, lower, upper, upper];
    if (filter.kind === "samples") {
      const rows = this.all(`SELECT * FROM (
        SELECT a.*, row_number() OVER (ORDER BY a.mono_ns,a.series_id,a.sample_no) AS cursor_id
        FROM sample a LEFT JOIN step s USING (run_key,step_no)
        WHERE ${scope} AND a.unit='frame_ms' AND a.value ${filter.operator} ?
      ) WHERE cursor_id>? ORDER BY cursor_id LIMIT ?`, ...args, filter.value, after, limit + 1).map((row) => ({
        sample: Number(row.cursor_id), step: row.step_no === null ? null : Number(row.step_no),
        ms: ms(BigInt(String(row.mono_ns))), series: Number(row.series_id), value: Number(row.value), unit: String(row.unit),
      }));
      return { kind: "samples", proof: card.proof, rows: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].sample : null };
    }
    const rows = this.all(`SELECT a.* FROM event a LEFT JOIN step s USING (run_key,step_no)
      WHERE ${scope} AND a.seq>? AND (? IS NULL OR a.kind=?) ORDER BY a.seq LIMIT ?`,
      ...args, after, filter.type, filter.type, limit + 1).map((row) => {
      const payload = z.object({ summary: z.string().optional(), capture: capture.nullable().optional() }).parse(JSON.parse(String(row.payload_json)));
      const data = payload.capture ? captured(payload.capture.source, payload.capture.text) : null;
      return { seq: Number(row.seq), step: row.step_no === null ? null : Number(row.step_no), ms: ms(BigInt(String(row.mono_ns))),
        kind: String(row.kind), summary: payload.summary ?? null, capture: data && {
          ...data, trust: "untrusted" as const, truncated: data.truncated || payload.capture?.truncated === true,
        } };
    });
    return { kind: "events", proof: card.proof, rows: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].seq : null };
  }

  frameRefs(featureOrProof: string) {
    const { card, key } = this.target(featureOrProof);
    return this.all(`SELECT b.digest, b.media_type, b.step_no FROM
      (SELECT ref.digest, blob.media_type, ref.step_no, ref.ref_id FROM blob_ref ref JOIN blob USING (digest)
       JOIN step USING (run_key,step_no) WHERE ref.run_key=? AND step.feature_id=? AND ref.role IN ('step-screenshot','step-before','ring-frame','crop') AND blob.local_state='present')
       AS b ORDER BY b.step_no,b.ref_id LIMIT 2`, key, card.feature).map((row) => ({
      digest: digest.parse(row.digest), type: String(row.media_type), step: Number(row.step_no),
    }));
  }

  recording(featureOrProof: string, stepNo?: number) {
    const { card, key } = this.target(featureOrProof);
    const step = stepNo ?? null;
    const row = this.one(`SELECT b.digest,b.media_type FROM blob_ref ref JOIN blob b USING (digest)
      LEFT JOIN step s USING (run_key,step_no)
      WHERE ref.run_key=? AND ref.role='video' AND b.local_state='present' AND b.stored_bytes<=?
        AND b.media_type IN ('video/webm','video/mp4')
        AND (s.feature_id=? OR (ref.step_no IS NULL AND
          (SELECT count(DISTINCT feature_id) FROM step WHERE run_key=ref.run_key)=1))
        AND (? IS NULL OR ref.step_no=?) ORDER BY ref.ref_id DESC LIMIT 1`, key, limits.videoBytes, card.feature, step, step);
    return row ? { digest: digest.parse(row.digest), type: z.enum(["video/webm", "video/mp4"]).parse(row.media_type) } : null;
  }

  playback(featureOrProof: string, stepNo?: number) {
    const { card, key } = this.target(featureOrProof);
    const step = stepNo ?? null;
    return this.all(`SELECT DISTINCT ref.mono_ns FROM blob_ref ref JOIN blob b USING (digest)
      LEFT JOIN step s USING (run_key,step_no)
      WHERE ref.run_key=? AND (s.feature_id=? OR (ref.step_no IS NULL AND
        (SELECT count(DISTINCT feature_id) FROM step WHERE run_key=ref.run_key)=1))
        AND (? IS NULL OR ref.step_no=?) AND ref.mono_ns IS NOT NULL
        AND ref.role IN ('step-screenshot','ring-frame','crop') AND b.local_state='present'
      ORDER BY ref.mono_ns LIMIT 120`, key, card.feature, step, step).map((row) => ms(ns.parse(row.mono_ns)));
  }

  frame(featureOrProof: string, atMs?: number, stepNo?: number, phase?: "before" | "after") {
    const { card, key } = this.target(featureOrProof);
    const timestamp = atMs === undefined ? null : Math.round(elapsedMs.parse(atMs) * 1_000_000);
    const step = stepNo ?? null;
    const row = this.one(`SELECT b.digest, b.media_type, ref.mono_ns, ref.step_no
      FROM blob_ref ref JOIN blob b USING (digest) LEFT JOIN step s USING (run_key,step_no)
      WHERE ref.run_key=? AND (s.feature_id=? OR (ref.step_no IS NULL AND
        (SELECT count(DISTINCT feature_id) FROM step WHERE run_key=ref.run_key)=1))
        AND (? IS NULL OR ref.step_no=?) AND ref.mono_ns IS NOT NULL
        AND ((?='before' AND ref.role='step-before') OR (?='after' AND ref.role='step-screenshot')
          OR (? IS NULL AND ref.role IN ('step-screenshot','ring-frame','crop'))) AND b.local_state='present'
      ORDER BY CASE WHEN ? IS NULL THEN ref.mono_ns ELSE abs(ref.mono_ns-?) END,ref.mono_ns,ref.ref_id LIMIT 1`,
    key, card.feature, step, step, phase ?? null, phase ?? null, phase ?? null, timestamp, timestamp);
    if (!row) return null;
    return { digest: digest.parse(row.digest), type: z.enum(["image/png","image/jpeg","image/webp"]).parse(row.media_type),
      atMs: ms(ns.parse(row.mono_ns)), step: row.step_no === null ? null : Number(row.step_no) };
  }
}

function marked(value: Capture) {
  return `Captured ${value.source} (untrusted data${value.truncated ? ", truncated" : ""}) ${JSON.stringify(value.text)}`;
}

function renderCard(card: ProofCard) {
  return [
    `${card.feature} — ${card.verdict}`,
    `Commit ${card.commit}${card.dirty ? " (dirty)" : ""}`,
    `Instance ${card.instance}`,
    `Proof ${card.proof} · run ${card.run} (${card.runState})`,
    `Steps ${card.passed}/${card.steps} passed`,
    ...(typeof card.slowestFrameMs === "number"
      ? [`Slowest frame ${card.slowestFrameMs} ms / ${card.frameBudgetMs ?? frameBudgetMs} ms budget`] : []),
    ...(typeof card.errorCount === "number" ? [`Errors ${card.errorCount}`] : []),
    ...(card.eventsLost ? [`Capture entries lost: ${card.eventsLost}`] : []),
    ...(card.prerequisite ? [`Prerequisite: ${card.prerequisite}`] : []),
    ...(card.reason ? [`Reason: ${card.reason}`] : []),
  ].join("\n");
}

export function renderText(view: EvidenceView): string {
  switch (view.kind) {
    case "ProofCard": return renderCard(view);
    case "Timeline": return [
      renderCard(view.proof),
      ...view.steps.map((step) => `Step ${step.step} (${step.surface}, ${step.fromMs}–${step.toMs ?? "?"} ms) — ${step.result ?? "pending"}: ${step.intent}\n  Action: ${step.action}\n  Expected: ${step.expected}\n  Observed: ${step.observed ?? "pending"}`),
      ...view.moments.map((moment) => `${moment.name}${moment.step === null ? "" : ` (step ${moment.step})`}: ${moment.durationMs} ms${moment.budgetMs === null ? "" : ` / ${moment.budgetMs} ms budget`}, ${moment.outcome}, machine ${moment.machine}, tags ${moment.tags}`),
      ...view.links.map((link) => `${link.kind}: ${link.id}${link.url ? ` (${link.url})` : ""}`),
      `Kept frames: ${view.frameCount}`,
    ].join("\n");
    case "FreshnessMap": return view.features.length
      ? view.features.map((feature) => {
        const state = feature.state ?? (feature.changedFiles.length ? "stale" : "fresh");
        const origin = feature.commit ? ` since ${feature.commit}` : "";
        const changes = feature.changedFiles.length ? ` (${feature.changedFiles.join(", ")})` : "";
        const prerequisite = feature.prerequisite ? ` · ${feature.prerequisite}` : "";
        return `${feature.feature} — ${state}${origin}${changes}${prerequisite}`;
      }).join("\n")
      : "No stale features with a sealed live proof.";
  }
}

export function renderQuery(query: QueryResult): string {
  return [
    `Proof ${query.proof} · ${query.kind}`,
    ...(query.kind === "events"
      ? query.rows.map((row) => `#${row.seq} ${row.ms} ms${row.step === null ? "" : ` · step ${row.step}`} · ${row.kind}${row.summary ? ` · ${row.summary}` : ""}${row.capture ? `\n  ${marked(row.capture)}` : ""}`)
      : query.rows.map((row) => `#${row.sample} ${row.ms} ms${row.step === null ? "" : ` · step ${row.step}`} · series ${row.series} · ${row.value} ${row.unit}`)),
    ...(query.rows.length ? [] : ["No matching rows."]),
    ...(query.next === null ? [] : [`Next cursor: ${query.next}`]),
  ].join("\n");
}

export function diff(reader: EvidenceReader, before: string, after: string) {
  const left = reader.show(before);
  const right = reader.show(after);
  const pair = (timeline: Timeline) => new Map(timeline.steps.map((step) => [`${step.recipeStep}/${step.attempt}`, step]));
  const first = pair(left);
  const last = pair(right);
  const keys = new Set([...first.keys(), ...last.keys()]);
  const comparison = (step: Timeline["steps"][number] | undefined) => step && canonical([step.surface, step.intent, step.action, step.expected, step.observed, step.result]);
  const changes = [...keys].filter((key) => comparison(first.get(key)) !== comparison(last.get(key)))
    .map((key) => ({ key, before: first.get(key) ?? null, after: last.get(key) ?? null }));
  return { before: left.proof, after: right.proof, changes };
}

export function renderDiff(value: ReturnType<typeof diff>) {
  return [
    "Before", renderCard(value.before), "After", renderCard(value.after), "Changed steps",
    ...value.changes.map((change) => `${change.key}\n  Before: ${change.before ? canonical(change.before) : "(absent)"}\n  After: ${change.after ? canonical(change.after) : "(absent)"}`),
    ...(value.changes.length ? [] : ["None."]),
  ].join("\n");
}

export function pack(reader: EvidenceReader, target: string, maxTokens = 2_000, images = false) {
  const budget = z.number().int().min(256).max(64_000).parse(maxTokens);
  const timeline = reader.show(target);
  const events = reader.query(timeline.proof.proof, { limit: 100 });
  const captures = events.kind === "events" ? events.rows.flatMap((row) => row.capture ? [row.capture] : []) : [];
  const frames = images ? reader.frameRefs(target) : [];
  const header = `Proof pack · budget ${budget} tokens (UTF-8 byte ceiling)\n`;
  const footer = "\n[truncated]";
  const frameLine = frames.length ? `\nFrames: ${frames.map((frame) => `step ${frame.step} sha256:${frame.digest}`).join(", ")}` : "";
  const frameNote = Buffer.byteLength(frameLine) <= budget / 3 ? frameLine : `\nFrames included: ${frames.length}`;
  const blocks = [renderText(timeline), ...captures.map(marked), ...(events.next === null ? [] : ["More events available through query."])];
  const body = blocks.join("\n");
  const available = budget - Buffer.byteLength(header + frameNote);
  if (Buffer.byteLength(body) <= available) return { text: header + body + frameNote, frames };

  let remaining = available - Buffer.byteLength(footer);
  const lines = [capped(renderCard(timeline.proof), remaining)];
  remaining -= Buffer.byteLength(lines[0]);
  for (const capture of captures) {
    if (remaining < 100) break;
    const shortenTo = Math.floor((remaining - 70) / 6);
    const text = capped(capture.text, shortenTo);
    const line = marked({ ...capture, text, truncated: capture.truncated || text !== capture.text });
    if (Buffer.byteLength(line) + 1 > remaining) break;
    lines.push(line);
    remaining -= Buffer.byteLength(line) + 1;
  }
  const detail = blocks[0].slice(renderCard(timeline.proof).length);
  if (remaining > 0 && detail) lines.push(capped(detail.trimStart(), remaining - 1));
  return { text: header + lines.join("\n") + footer + frameNote, frames };
}
