import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";
import { putBlob } from "./blobs.js";
import { eventHash, sealBundle, stepsDigest } from "./bundle.js";
import { Catalog } from "./catalog.js";
import type { Row } from "./catalog.js";
import { deviceKey } from "./device.js";
import { fileDigest, repoPath } from "./feature-map.js";
import { canonical, captured, entry, expectationReview, id, limits, namedChecks, sha256, startInput, wallNs } from "./model.js";
import { shellArg, ToolError } from "./tool-errors.js";
import type { CheckedEntry, Entry, StartInput } from "./model.js";

export type StoreOptions = { directory: string; root: string; keyFile?: string };

export class EvidenceStore extends Catalog {
  readonly keyFile?: string;
  readonly root: string;

  constructor(options: StoreOptions) {
    super(options.directory);
    this.keyFile = options.keyFile;
    this.root = resolve(options.root);
  }

  start(input: StartInput): string {
    const run = startInput.parse(input);
    const now = wallNs();
    const device = deviceKey(this.keyFile);
    const checked = run.features.map((feature) => {
      if (fileDigest(this.root, feature.path) !== feature.fileDigest) throw new Error(`Feature map changed: ${feature.path}`);
      return {
        feature,
        sources: Object.fromEntries(feature.sourcePaths.map((path) => [path, fileDigest(this.root, path)])),
      };
    });
    return this.transaction(() => {
      const existing = this.one("SELECT * FROM device WHERE device_id=?", device.id);
      if (!existing) this.insert("device", { device_id: device.id, public_key: device.publicPem, label: device.label, created_ns: now });
      const seq = existing?.next_seq ?? 1n;
      const stamp = {
        instance_id: run.stamp.instanceId,
        app_version: run.stamp.appVersion,
        build_commit: run.stamp.buildCommit,
        worktree_dirty: Number(run.stamp.worktreeDirty),
        source_fingerprint: run.stamp.sourceFingerprint,
        data_dir_digest: run.stamp.dataDirDigest,
        doctor_json: canonical(run.stamp.doctor),
        os_json: canonical(run.stamp.os),
      };
      const priorStamp = this.one("SELECT * FROM instance_snapshot WHERE instance_id=?", stamp.instance_id);
      if (priorStamp) {
        const { captured_ns: _captured, ...previous } = priorStamp;
        if (canonical(previous) !== canonical(stamp)) throw new Error("Instance already has a different doctor stamp");
      } else {
        this.insert("instance_snapshot", { ...stamp, captured_ns: now });
      }
      this.insert("run", {
        run_id: run.runId, device_id: device.id, device_seq: seq, instance_id: stamp.instance_id, status: "recording",
        skill: run.skill, agent_json: canonical({ label: run.agent, context: run.context }), started_wall_ns: now, source_commit: stamp.build_commit,
        feature_map_digest: sha256(canonical([...new Set(run.features.map((f) => `${f.path}:${f.fileDigest}`))].sort())), capture_level: run.captureLevel,
      });
      const key = this.run(run.runId).run_key;
      for (const { feature, sources } of checked) {
        repoPath(this.root, feature.path);
        this.insert("feature_ref", {
          run_key: key, feature_id: feature.id, feature_path: feature.path, subfeature_id: feature.subfeature,
          entry_point: feature.entryPoint, recipe_digest: sha256(canonical(feature.recipe)), feature_file_digest: feature.fileDigest,
          recipe_json: canonical({ title: feature.title, steps: feature.recipe, sources, ways: feature.ways, outcome: feature.outcome, outcomeChecks: feature.outcomeChecks }),
        });
      }
      this.write("UPDATE device SET next_seq=next_seq+1 WHERE device_id=?", device.id);
      return run.runId;
    });
  }

  append(runId: string, entries: readonly Entry[], dropped = 0): void {
    const records = z.array(entry).parse(entries);
    z.number().int().nonnegative().parse(dropped);
    this.transaction(() => {
      const run = this.run(runId);
      if (run.manifest_digest !== null) throw new ToolError(`Run ${runId} is sealed`, "blackbox run start --run NEW_ID --doctor STAMP.json");
      const used = this.one(`SELECT
        (SELECT coalesce(sum(length(CAST(payload_json AS BLOB))),0) FROM event WHERE run_key=?) +
        (SELECT coalesce(sum(stored_bytes),0) FROM blob WHERE digest IN (SELECT digest FROM blob_ref WHERE run_key=?)) AS bytes`,
        run.run_key, run.run_key);
      const budget = { left: limits.runBytes - Number(used?.bytes) };
      if (dropped) {
        this.write("UPDATE run SET events_lost=events_lost+?, status='incomplete' WHERE run_key=?", dropped, run.run_key);
        run.events_lost = Number(run.events_lost) + dropped;
      }
      for (const item of records) this.record(run, item, budget);
    });
  }

  setAction(runId: string, stepNo: number, action: string) {
    return this.transaction(() => {
      const run = this.run(runId);
      if (run.manifest_digest !== null) throw new ToolError(`Run ${runId} is sealed`, "blackbox run start --run NEW_ID --doctor STAMP.json");
      if (!this.write("UPDATE step SET action_json=? WHERE run_key=? AND step_no=? AND result IS NULL",
        canonical(action), run.run_key, stepNo).changes) throw new Error("Select an open step");
    });
  }

  seal(runId: string) { return sealBundle(this, id.parse(runId), this.keyFile); }

  private record(run: Row, item: CheckedEntry, budget: { left: number }): void {
    const key = run.run_key;
    const started = BigInt(String(run.started_wall_ns));
    const capturedOffset = "atMs" in item && item.atMs !== undefined ? BigInt(Math.round(item.atMs * 1_000_000)) : undefined;
    const wall = capturedOffset === undefined ? wallNs() : started + capturedOffset;
    // Wall-derived elapsed time keeps independently invoked CLI steps on the same run clock.
    const mono = wall - started;
    const previousOffset = capturedOffset === undefined
      ? BigInt(String(this.one("SELECT mono_ns FROM event WHERE run_key=? ORDER BY seq DESC LIMIT 1", key)?.mono_ns ?? 0n))
      : 0n;
    const offset = capturedOffset ?? (mono < previousOffset ? previousOffset : mono);
    switch (item.kind) {
      case "begin": {
        const recipe = this.recipe(key, item.featureId);
        if (item.way && !recipe.ways.some(({ id }) => id === item.way)) {
          throw new ToolError("Unknown entry point", `blackbox coverage ${shellArg(item.featureId)} --json`);
        }
        if (item.check && !recipe.outcomeChecks.some(({ id }) => id === item.check)) {
          throw new ToolError("Unknown outcome check", `blackbox coverage ${shellArg(item.featureId)} --json`);
        }
        const failed = this.one(`SELECT s.expected_json FROM step s JOIN run r USING (run_key)
          WHERE s.feature_id=? AND s.recipe_step_id=? AND s.result='fail'
          AND (s.run_key=? AND s.attempt_no<? OR s.run_key<>? AND r.ended_wall_ns<=? AND r.manifest_digest IS NOT NULL)
          ORDER BY s.run_key=? DESC, r.ended_wall_ns DESC, s.attempt_no DESC LIMIT 1`,
          item.featureId, item.recipeStepId, key, item.attempt, key, started, key);
        const before = failed ? z.string().parse(JSON.parse(String(failed.expected_json))) : undefined;
        const accepted = before && before !== item.expected ? this.one(`SELECT 1 FROM step
          WHERE run_key=? AND feature_id=? AND recipe_step_id=? AND attempt_no<?
            AND json_extract(review_json,'$.before')=? AND json_extract(review_json,'$.after')=?
            AND json_extract(review_json,'$.acceptedBy') IS NOT NULL LIMIT 1`,
          key, item.featureId, item.recipeStepId, item.attempt, before, item.expected) : undefined;
        const review = before && before !== item.expected && !accepted
          ? canonical({ before, after: item.expected }) : null;
        this.insert("step", {
          run_key: key, step_no: item.stepNo, feature_id: item.featureId, recipe_step_id: item.recipeStepId, attempt_no: item.attempt,
          surface: item.surface, intent: item.intent, action_json: canonical(item.action), expected_json: canonical(item.expected), started_mono_ns: offset,
          entry_way: item.way ?? (recipe.ways.length === 1 ? recipe.ways[0].id : null),
          outcome_check: item.check ?? null, review_json: review,
        });
        this.recordEvent(run, budget, offset, wall, item.stepNo, "action", { summary: "Step began" });
        break;
      }
      case "accept-check": {
        const row = this.one("SELECT review_json FROM step WHERE run_key=? AND step_no=?", key, item.stepNo);
        if (typeof row?.review_json !== "string") throw new Error(`Step ${item.stepNo} has no changed expectation to accept`);
        const review = expectationReview.parse(JSON.parse(row.review_json));
        if (review.acceptedBy && review.acceptedBy !== item.by) throw new Error("The changed expectation already has a reviewer");
        this.write("UPDATE step SET review_json=? WHERE run_key=? AND step_no=?",
          canonical({ ...review, acceptedBy: item.by }), key, item.stepNo);
        break;
      }
      case "observe":
        if (!this.write(`UPDATE step SET observed_json=?, result=?, ended_mono_ns=max(started_mono_ns, ?)
          WHERE run_key=? AND step_no=? AND result IS NULL`, canonical(item.observed), item.result, offset, key, item.stepNo).changes) {
          throw new Error(`Step does not exist or already has a result: ${item.stepNo}`);
        }
        this.recordEvent(run, budget, offset, wall, item.stepNo, "assertion", { summary: `Step ${item.result}` });
        break;
      case "event": {
        const capture = item.capture ? captured(item.capture.source, item.capture.text) : null;
        this.recordEvent(run, budget, offset, wall, item.stepNo ?? null, item.type, {
          summary: item.summary,
          capture: capture && { ...capture, truncated: capture.truncated || item.capture?.truncated === true },
        });
        break;
      }
      case "sample":
        if (run.capture_level !== "verdict") this.write(`INSERT INTO sample VALUES (?, ?, ?,
          (SELECT coalesce(max(sample_no),0)+1 FROM sample WHERE run_key=? AND series_id=?), ?, ?, ?)`,
          key, item.seriesId, offset, key, item.seriesId, item.stepNo ?? null, item.value, item.unit);
        break;
      case "moment":
        this.write(`INSERT INTO moment VALUES (?, (SELECT coalesce(max(moment_no),0)+1 FROM moment WHERE run_key=?),
          ?, ?, ?, ?, ?, ?, ?)`, key, key, item.stepNo ?? null, item.name, canonical(item.tags), item.durationMs,
          item.budgetMs ?? null, item.outcome, canonical(item.machine));
        break;
      case "link":
        this.insert("evidence_link", { link_id: randomUUID(), run_key: key, step_no: item.stepNo ?? null,
          kind: item.type, external_id: item.externalId, url: item.url ?? null, created_ns: wall });
        break;
      case "screenshot":
        if (run.capture_level !== "verdict") this.frame(run, budget, item, offset, wall);
        break;
      case "video":
        this.frame(run, budget, item, offset, wall);
        break;
      case "ring-frame":
        if (run.capture_level === "frames") this.frame(run, budget, item, offset, wall);
        break;
      case "verdict": {
        const steps = this.all("SELECT * FROM step WHERE run_key=? AND feature_id=? ORDER BY attempt_no, step_no", key, item.featureId);
        const latest = new Map(steps.map((step) => [step.recipe_step_id, step]));
        const recipe = this.recipe(key, item.featureId);
        const byCheck = new Map([...latest.values()].flatMap((step) => step.outcome_check ? [[step.outcome_check, step.result]] : []));
        const passedChecks = recipe.outcomeChecks.filter(({ id }) => byCheck.get(id) === "pass");
        if (item.way && !recipe.ways.some(({ id }) => id === item.way))
          throw new ToolError("Unknown entry point", `blackbox coverage ${shellArg(item.featureId)} --json`);
        if (item.state === "verified-live") {
          const changed = [...latest.values()].find((step) => typeof step.review_json === "string" &&
            !expectationReview.parse(JSON.parse(step.review_json)).acceptedBy);
          if (changed) throw new ToolError(`Step ${changed.step_no}: the check was changed before this passed`,
            `after human approval, blackbox accept-check --run ${shellArg(String(run.run_id))} --step ${changed.step_no} --by REVIEWER`);
          const failed = [...latest.values()].find((step) => step.result !== "pass");
          if (Number(run.events_lost) || steps.some((step) => step.result === null) || !latest.size || failed) {
            const fix = failed?.result ? `blackbox step begin --feature ${shellArg(item.featureId)} --recipe ${shellArg(String(failed.recipe_step_id))} --attempt ${Number(failed.attempt_no) + 1} --help`
              : `blackbox verdict blocked --feature ${shellArg(item.featureId)} --prerequisite REASON`;
            throw new ToolError("verified-live requires a complete run with passing steps for this feature", fix);
          }
          const missing = recipe.outcomeChecks.find(({ id }) => byCheck.get(id) !== "pass");
          if (missing) throw new ToolError(`Outcome check not passed: ${missing.id}`,
            `blackbox step begin --feature ${shellArg(item.featureId)} --check ${shellArg(missing.id)} --help`);
          if (item.way && ![...latest.values()].some((step) => step.entry_way === item.way))
            throw new ToolError("The named entry point was not driven", `blackbox step begin --feature ${shellArg(item.featureId)} --way ${shellArg(item.way)} --help`);
        }
        const previous = this.one(`SELECT v.verdict_id, v.created_ns FROM verdict v WHERE run_key=? AND feature_id=?
          ORDER BY created_ns DESC, verdict_id DESC LIMIT 1`, key, item.featureId);
        const last = previous ? BigInt(String(previous.created_ns)) : -1n;
        this.insert("verdict", {
          verdict_id: randomUUID(), run_key: key, feature_id: item.featureId, state: item.state,
          prerequisite: item.prerequisite ?? null, policy_version: "1", basis_digest: stepsDigest(steps),
          checks_json: recipe.outcomeChecks.length || item.way ? canonical({ passed: passedChecks, way: item.way }) : null,
          reason_json: canonical(item.reason), supersedes_verdict_id: previous?.verdict_id ?? null,
          created_ns: last >= wall ? last + 1n : wall,
        });
        break;
      }
    }
  }

  private recipe(key: Row["run_key"], feature: string) {
    const row = this.one("SELECT recipe_json FROM feature_ref WHERE run_key=? AND feature_id=?", key, feature);
    if (typeof row?.recipe_json !== "string") throw new ToolError("Feature does not belong to this run", "blackbox map sync DIRECTORY");
    return z.object({ ways: namedChecks, outcomeChecks: namedChecks }).parse(JSON.parse(row.recipe_json));
  }

  private lose(run: Row) {
    this.write("UPDATE run SET events_lost=events_lost+1, status='incomplete' WHERE run_key=?", run.run_key);
    run.events_lost = Number(run.events_lost) + 1;
  }

  private recordEvent(run: Row, budget: { left: number }, mono: bigint, wall: bigint, number: number | null, kind: string, payload: unknown) {
    if (run.capture_level === "verdict") return;
    const json = canonical(payload);
    const bytes = Buffer.byteLength(json);
    if (bytes > limits.eventBytes || bytes > budget.left) { this.lose(run); return; }
    const last = this.one("SELECT seq, event_hash FROM event WHERE run_key=? ORDER BY seq DESC LIMIT 1", run.run_key);
    const event = { seq: Number(last?.seq ?? 0) + 1, mono_ns: mono, wall_ns: wall, step_no: number,
      kind, payload_json: json, prev_hash: last?.event_hash ?? null };
    this.insert("event", { ...event, run_key: run.run_key, event_hash: eventHash(event) });
    budget.left -= bytes;
  }

  private frame(run: Row, budget: { left: number }, item: Extract<CheckedEntry, { kind: "screenshot" | "ring-frame" | "video" }>, mono: bigint, wall: bigint) {
    if (!item.data.byteLength || item.data.byteLength > (item.kind === "video" ? limits.videoBytes : limits.frameBytes)) { this.lose(run); return; }
    const digest = sha256(item.data);
    const existing = this.one("SELECT media_type FROM blob WHERE digest=?", digest);
    if (existing && existing.media_type !== item.mediaType) throw new Error("Blob media type conflict");
    const role = item.kind === "screenshot" ? item.phase === "before" ? "step-before" : "step-screenshot" : item.kind;
    const stepNo = item.stepNo ?? null;
    const keptBecause = item.kind !== "ring-frame" ? "checkpoint" : item.reason === "missed-budget" ? "budget-miss" : item.reason;
    if (this.one(`SELECT 1 FROM blob_ref WHERE run_key=? AND step_no IS ? AND role=? AND digest=?
      AND (? IN ('step-screenshot','step-before') OR mono_ns=?)`, run.run_key, stepNo, role, digest, role, mono)) return;
    const reused = this.one("SELECT 1 FROM blob_ref WHERE run_key=? AND digest=? LIMIT 1", run.run_key, digest);
    if (!reused && item.data.byteLength > budget.left) { this.lose(run); return; }
    if (!reused) putBlob(this.directory, digest, item.data);
    if (!reused) budget.left -= item.data.byteLength;
    if (!existing) this.insert("blob", {
      digest, media_type: item.mediaType, codec: "identity", raw_bytes: item.data.byteLength, stored_bytes: item.data.byteLength,
      local_state: "present", created_ns: wall,
    });
    this.insert("blob_ref", {
      run_key: run.run_key, step_no: stepNo, role, kept_because: keptBecause, mono_ns: mono, digest,
    });
  }
}
