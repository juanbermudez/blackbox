import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { EvidenceReader, EvidenceStore, exportBundle, importBundle, loadFeatureMap, renderHuman, renderProofComment,
  renderProofHtml, sha256, verifyBundle } from "../dist/index.js";

const clip = fileURLToPath(new URL("./fixtures/clip.webm", import.meta.url));
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const feature = "composer#send";
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
const image2 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1RsAAAAASUVORK5CYII=", "base64");
const stamp = { instanceId: "fixture", appVersion: "1", buildCommit: "a".repeat(40), worktreeDirty: false,
  sourceFingerprint: "fixture", dataDirDigest: "b".repeat(64), doctor: { healthy: true, checks: [{ name: "App opened", status: "pass" }] } };

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "blackbox-surfaces-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "map"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/composer.js"), "fixture 1");
  writeFileSync(join(root, "map/composer.md"), `# Composer
## Sub-features

- \`send\` Send a message.
## Entry points

- \`sidebar\` Open a thread from the sidebar
- \`shortcut\` Use the keyboard shortcut
- \`menu\` Use the menu
## User outcome

The sent message stays in the thread after reload.
## Outcome checks

- \`persisted\` The message is still visible after reload
## Source

- \`src/composer.js\`
`);
  const dir = join(root, ".evidence");
  const options = { root, directory: dir, keyFile: join(root, "device.pem") };
  const run = (...args) => spawnSync(process.execPath, ["--no-warnings", cli, ...args, "--root", root],
    { cwd: root, encoding: "utf8", env: { ...process.env, EVIDENCE_KEY_FILE: options.keyFile } });
  return { root, dir, options, run };
}

const start = (store, root, runId) => store.start({ runId, stamp, skill: "surface-test",
  context: { environment: "local", data: "seed", mocked: ["payments"] }, features: loadFeatureMap(root, "map") });
const begin = (stepNo, overrides = {}) => ({ kind: "begin", stepNo, featureId: feature, recipeStepId: "reload",
  surface: "browser", intent: "Reload the thread", action: "Reload", expected: "Exactly one message stays",
  way: "sidebar", check: "persisted", ...overrides });
const observe = (stepNo, result) => ({ kind: "observe", stepNo, result, observed: result === "pass" ? "One stays" : "Message vanished" });
const claim = { kind: "verdict", featureId: feature, state: "verified-live" };

test("coverage names each gap, changed checks require acceptance, and the outcome and screenshots survive import", (t) => {
  const { root, options, run } = setup(t);
  const store = new EvidenceStore(options);
  t.after(() => store.close());
  start(store, root, "blocked");
  store.append("blocked", [{ ...claim, state: "verified-unreachable", way: "menu", prerequisite: "Demo workspace" }]);
  store.seal("blocked");

  start(store, root, "retry");
  store.append("retry", [begin(1), observe(1, "fail"), begin(2, { attempt: 2, expected: "A message appears" }),
    { kind: "screenshot", stepNo: 2, phase: "before", atMs: 10, mediaType: "image/png", data: image },
    { kind: "sample", stepNo: 2, seriesId: 1, unit: "frame_ms", atMs: 15, value: 50 },
    { kind: "sample", stepNo: 2, seriesId: 1, unit: "frame_ms", atMs: 20, value: 184 },
    { kind: "screenshot", stepNo: 2, atMs: 20, mediaType: "image/png", data: image2 }, observe(2, "pass")]);
  const refused = run("verdict", "verified-live", "--feature", feature, "--compact");
  assert.equal(refused.status, 1);
  assert.deepEqual(JSON.parse(refused.stderr), { error: "Step 2: the check was changed before this passed",
    fix: "after human approval, blackbox accept-check --run 'retry' --step 2 --by REVIEWER" });
  assert.equal(run("attach-video", clip, "--step", "2", "--compact").status, 0);
  store.append("retry", [{ kind: "accept-check", stepNo: 2, by: "Fixture reviewer" }, claim]);
  const bundle = store.seal("retry");
  const reader = new EvidenceReader(options);
  t.after(() => reader.close());
  const view = reader.show(feature);
  assert.equal(view.proof.verdict, "verified-live");
  assert.deepEqual(view.proof.outcomeChecks.map(({ id }) => id), ["persisted"]);
  assert.deepEqual(view.issues.map(({ kind, step }) => [kind, step]), [["changed-check", 2], ["failed-step", 1], ["frame", 2]]);
  assert.match(renderHuman(view), /Verified with issues[\s\S]*134 ms over the 50 ms budget[\s\S]*The sent message stays[\s\S]*Tested locally with seed data · Mocked payments[\s\S]*1 of 3 ways in proven/);
  assert.doesNotMatch(renderHuman(view), /Fixture reviewer|[a-f0-9]{40}/);
  assert.equal(reader.recording(feature, 2).type, "video/webm");
  assert.ok(view.video);
  assert.equal(reader.frame(feature, 0, 2, "before").digest, sha256(image));
  assert.equal(reader.frame(feature, 0, 2, "after").digest, sha256(image2));
  assert.deepEqual(view.proof.coverage.ways.map(({ state }) => state), ["proven", "unproven", "unreachable"]);
  assert.deepEqual(JSON.parse(run("coverage", feature, "--json").stdout)[0], view.proof.coverage);
  assert.match(renderProofComment(view), /Verified with issues/);
  assert.doesNotMatch(renderProofHtml(view, { mimeType: "image/png", data: image }), /Fixture reviewer|rowsDigest|[a-f0-9]{40}/);
  writeFileSync(join(root, "src/composer.js"), "fixture 2");
  assert.equal(reader.coverage(feature)[0].ways[0].state, "stale");
  const path = join(root, "run.aeb");
  assert.equal(exportBundle(reader, "retry", path), bundle);
  const imported = new EvidenceStore({ ...options, directory: join(root, "imported") });
  t.after(() => imported.close());
  assert.equal(importBundle(imported, path), bundle);
  assert.equal(verifyBundle(imported, "retry"), bundle);
});

test("a live outcome requires its check and a boundary value of 50 ms is quiet", (t) => {
  const { root, options, run } = setup(t);
  const store = new EvidenceStore(options);
  t.after(() => store.close());
  start(store, root, "quiet");
  store.append("quiet", [begin(1, { check: undefined }), observe(1, "pass")]);
  assert.throws(() => store.append("quiet", [claim]), /Outcome check not passed: persisted/);
  store.append("quiet", [begin(2, { attempt: 2 }),
    { kind: "sample", stepNo: 2, seriesId: 1, unit: "frame_ms", atMs: 20, value: 50 }, observe(2, "pass"), claim]);
  store.seal("quiet");
  const reader = new EvidenceReader(options);
  t.after(() => reader.close());
  assert.match(renderHuman(reader.show(feature)), /Verified on this build/);
  const full = JSON.parse(run("show", feature, "--json").stdout);
  const brief = JSON.parse(run("show", feature, "--compact").stdout);
  assert.equal(brief.proof, full.proof.proof);
  assert.equal(brief.verdict, "verified-live");
  assert.equal(Object.hasOwn(brief, "bundle"), false);
  assert.match(run("show", feature, "--step", "999").stderr, /^blackbox: error: No step 999.+; fix: blackbox show '.+' --detail/u);
});

test("read-only version 3 and migrated catalogs retain the existing bundle digest", (t) => {
  const { root, dir, options } = setup(t);
  const store = new EvidenceStore(options);
  store.start({ runId: "legacy", stamp, skill: "legacy", features: loadFeatureMap(root, "map").map((row) => ({ ...row, outcomeChecks: [] })) });
  store.append("legacy", [{ ...claim, state: "source-only" }]);
  const bundle = store.seal("legacy");
  store.close();
  const db = new DatabaseSync(join(dir, "evidence.db"));
  try {
    db.exec("ALTER TABLE step DROP COLUMN entry_way; ALTER TABLE step DROP COLUMN outcome_check; ALTER TABLE step DROP COLUMN review_json; ALTER TABLE verdict DROP COLUMN checks_json;");
    const table = db.prepare("SELECT sql FROM sqlite_schema WHERE name='blob_ref'").get().sql;
    const objects = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='blob_ref' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
    db.exec(table.replace("CREATE TABLE blob_ref (", "CREATE TABLE old_blob_ref (").replace(" 'step-before',", ""));
    db.exec("INSERT INTO old_blob_ref SELECT * FROM blob_ref; DROP TABLE blob_ref; ALTER TABLE old_blob_ref RENAME TO blob_ref;");
    for (const { sql } of objects) db.exec(sql);
    db.exec("PRAGMA user_version=3");
  } finally { db.close(); }
  const reader = new EvidenceReader(options);
  assert.match(renderHuman(reader.show(feature)), /Couldn't verify/);
  assert.equal(verifyBundle(reader, "legacy"), bundle);
  reader.close();
  const migrated = new EvidenceStore(options);
  t.after(() => migrated.close());
  assert.equal(migrated.one("PRAGMA user_version").user_version, 4n);
  assert.equal(verifyBundle(migrated, "legacy"), bundle);
  start(migrated, root, "new");
  migrated.append("new", [begin(1), { kind: "screenshot", phase: "before", stepNo: 1, mediaType: "image/png", data: image }, observe(1, "pass"), claim]);
  assert.match(migrated.seal("new"), /^[a-f0-9]{64}$/u);
});

test("sessions name their build and comparisons carry the earlier step's span", (t) => {
  const { root, options } = setup(t);
  const store = new EvidenceStore(options);
  t.after(() => store.close());
  const sample = (stepNo, atMs) => ({ kind: "sample", stepNo, seriesId: 1, unit: "frame_ms", atMs, value: 20 });
  store.start({ runId: "first", stamp: { ...stamp, instanceId: "first-build", sourceFingerprint: "first" }, skill: "surface-test",
    features: loadFeatureMap(root, "map") });
  store.append("first", [begin(1), sample(1, 10), sample(1, 40), observe(1, "pass"), claim]);
  store.seal("first");
  start(store, root, "second");
  store.append("second", [begin(1), observe(1, "fail"), begin(2, { attempt: 2 }), sample(2, 60), sample(2, 90), observe(2, "pass"), claim]);
  store.seal("second");
  start(store, root, "third");
  store.append("third", [begin(1), sample(1, 5), sample(1, 30), observe(1, "pass"), claim]);
  store.seal("third");
  const reader = new EvidenceReader(options);
  t.after(() => reader.close());
  const latest = reader.show(feature);
  assert.deepEqual(latest.sessions.map(({ sameBuild }) => sameBuild), [true, true, false]);
  assert.equal(latest.comparisons[0].before, "Earlier session");
  assert.equal(typeof latest.comparisons[0].beforeFromMs, "number");
  const retried = reader.show(latest.sessions[1].proof);
  const attempt = retried.comparisons.find(({ before }) => before === "Earlier attempt");
  const earlier = retried.steps.find(({ step }) => step === attempt.step);
  assert.deepEqual([attempt.beforeFromMs, attempt.beforeToMs], [earlier.fromMs, earlier.toMs]);
  const html = renderProofHtml(latest);
  assert.match(html, /Session 3 · .+ · Verified · This build/);
  assert.match(html, /Session 1 · .+ · Verified · Different build/);
});

test("common CLI mistakes name the exact command that fixes them", (t) => {
  const { root, run } = setup(t);
  const fixOf = (...args) => JSON.parse(run(...args, "--compact").stderr).fix;
  assert.equal(fixOf("run", "start"), "blackbox run start --doctor STAMP.json");
  assert.equal(fixOf("install", "nohost", "--dry-run"), "blackbox hosts");
  assert.equal(fixOf("show", "composer#missing"), "blackbox coverage");
  writeFileSync(join(root, "stamp.json"), JSON.stringify(stamp));
  assert.equal(run("map", "sync", "map").status, 0);
  assert.equal(run("run", "start", "--run", "done", "--doctor", "stamp.json").status, 0);
  assert.equal(run("seal", "--run", "done").status, 0);
  assert.equal(fixOf("verdict", "blocked", "--run", "done", "--feature", feature, "--prerequisite", "x"),
    "blackbox run start --run NEW_ID --doctor STAMP.json");
});
