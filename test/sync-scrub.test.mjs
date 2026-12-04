import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { blobPath, putBlob } from "../dist/blobs.js";
import { exportBundle, importBundle, manifestFor } from "../dist/bundle.js";
import { canonical, limits, sha256 } from "../dist/model.js";
import { EvidenceStore } from "../dist/store.js";
import { publicationSchema } from "../dist/sync-protocol.js";
import { preparePublication, redactSharedText } from "../dist/sync-scrub.js";

const personal = "Synthetic Client Name";
const email = "synthetic.client@example.test";
const secret = "sk_live_seeded_credential_do_not_share";
const cookie = "fixture_cookie=a_cookie_value_123";
const privatePath = "/Users/synthetic/customer-records";
const host = "synthetic-host.internal";
const privateUnit = "named-person-counter";
const frame = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
const transcript = Buffer.from(`raw transcript ${personal} ${secret}`);
const originalFrame = sha256(frame);
const originalTranscript = sha256(transcript);
const commit = "a".repeat(40);
const feature = "composer#send";
const blocked = "composer#draft";
const stamp = {
  instanceId: host, appVersion: "1.0.0", buildCommit: commit, worktreeDirty: false,
  sourceFingerprint: privatePath, dataDirDigest: sha256(privatePath),
  doctor: { healthy: true, checks: [{ name: "health", status: "pass", detail: `Cookie: ${cookie}` }] },
  os: { hostname: host, environment: secret },
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "evidence-scrub-"));
  const options = { root, directory: join(root, "evidence"), keyFile: join(root, "device.pem"), run: "fixture" };
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const source = "fixture feature map";
  writeFileSync(join(root, "map.md"), source);
  const features = [feature, blocked].map((id) => ({ id, path: "map.md", fileDigest: sha256(source),
    subfeature: id.split("#")[1], title: personal, entryPoint: privatePath, recipe: [email, secret], sourcePaths: [] }));
  const store = new EvidenceStore(options);
  try {
    store.start({ runId: options.run, features, captureLevel: "frames", stamp, agent: secret, skill: "fixture" });
    store.append(options.run, [
      { kind: "begin", stepNo: 1, atMs: 2, featureId: feature, recipeStepId: "submit", surface: "browser",
        intent: "Submit follow-up", action: `Type ${personal}`, expected: `Path ${privatePath}` },
      { kind: "observe", stepNo: 1, atMs: 3, observed: email, result: "pass" },
      { kind: "begin", stepNo: 2, atMs: 4, featureId: feature, recipeStepId: "reload", surface: "browser",
        intent: `Open ${email} with ${secret}`, action: `Cookie: ${cookie}`, expected: host },
      { kind: "observe", stepNo: 2, atMs: 5, observed: personal, result: "pass" },
      { kind: "event", stepNo: 1, atMs: 6, type: "page_text", summary: privatePath,
        capture: { source: "page text", text: `${personal} ${email}`, truncated: false } },
      { kind: "event", stepNo: 1, atMs: 7, type: "console_error", summary: `Authorization: Bearer ${secret}` },
      { kind: "event", atMs: 8, type: "timing", summary: JSON.stringify({ requestBody: personal, cookie, durationMs: 13 }) },
      { kind: "event", atMs: 9, type: "transcript", summary: secret,
        capture: { source: "transcript", text: transcript.toString(), truncated: false } },
      { kind: "sample", stepNo: 1, atMs: 10, seriesId: 1, unit: "frame_ms", value: 73 },
      { kind: "sample", atMs: 11, seriesId: 2, unit: "terminal_ms", value: 12 },
      { kind: "sample", atMs: 12, seriesId: 22, unit: privateUnit, value: 123 },
      { kind: "moment", stepNo: 1, name: "composer.send", durationMs: 17, budgetMs: 50, outcome: "ok", tags: { detail: secret },
        machine: { load1: 3.25, swapUsedMb: 32, thermalState: "fair", memoryPressure: "warn", hostname: host, cwd: privatePath } },
      { kind: "moment", stepNo: 2, name: `Open ${secret}`, durationMs: 31, outcome: "error",
        machine: { loadAverage: [2.5, 3, 3.2], swapUsage: `total = 1024.00M  used = 95.50M  free = 928.50M (${host})`, thermal: host } },
      { kind: "moment", name: "scenario-wall", durationMs: 42, outcome: "ok", machine: { load: -5, swap: 0, memoryPressure: personal } },
      { kind: "link", stepNo: 1, type: "sentry-event", externalId: personal, url: `https://${host}/event?value=${secret}` },
      { kind: "screenshot", stepNo: 1, atMs: 12, data: frame, mediaType: "image/png" },
      { kind: "ring-frame", atMs: 14, reason: "console-error", data: frame, mediaType: "image/png" },
      { kind: "verdict", featureId: feature, state: "failed", reason: personal },
      { kind: "verdict", featureId: feature, state: "verified-live", reason: email },
      { kind: "verdict", featureId: blocked, state: "blocked", prerequisite: `${email} ${secret}` },
    ]);
    const key = store.run(options.run).run_key;
    putBlob(options.directory, originalTranscript, transcript);
    store.insert("blob", { digest: originalTranscript, raw_bytes: transcript.length, stored_bytes: transcript.length,
      media_type: "application/x-asciicast", codec: "identity", local_state: "present", created_ns: 0 });
    store.insert("blob_ref", { run_key: key, role: "transcript", kept_because: "manual", digest: originalTranscript });
    const bundleId = store.seal(options.run);
    const manifest = manifestFor(store, options.run);
    const signature = store.run(options.run).signature;
    const exportFile = join(root, "fixture.aeb");
    assert.equal(exportBundle(store, options.run, exportFile), bundleId);
    const latest = store.one("SELECT verdict_id FROM verdict WHERE feature_id=? ORDER BY created_ns DESC LIMIT 1", feature).verdict_id;
    return { options, features, bundleId, manifest, signature, exportFile, latest };
  } finally { store.close(); }
}

function assertPrivacy(prepared, { manifest, signature }) {
  const shared = JSON.stringify(prepared.publication) + JSON.stringify(prepared.report) +
    [...prepared.objects.values()].map((data) => Buffer.from(data).toString("utf8")).join("");
  for (const value of [personal, email, secret, cookie, privatePath, host, privateUnit, signature,
    manifest.deviceId, manifest.rowsDigest, "PUBLIC KEY", originalTranscript]) {
    assert(!shared.includes(value), `Private fixture value escaped the scrub: ${value}`);
  }
  assert.deepEqual(publicationSchema.parse(prepared.publication), prepared.publication);
}

test("verdict publication uses the signed bundle ID and only the latest proof and scrubbed catalog", (t) => {
  const local = fixture(t);
  const result = preparePublication(local.options);
  const { publication, objects, report } = result;
  assert.equal(publication.bundleId, local.bundleId);
  assert.equal(publication.bundleId, sha256(canonical(local.manifest)));
  assert.deepEqual(publication.attachments, []);
  assert.equal(objects.size, 0);
  assert.equal(report.level, "verdict");
  assert.equal(report.proofCount, 2);
  assert.equal(report.objectCount, 0);
  assert.equal(report.objectBytes, 0);
  assert(report.redactions > 0);
  assert(!JSON.stringify(publication).includes(originalFrame));
  const proof = publication.proofs.find((proof) => proof.feature === feature);
  assert.equal(proof.proof, local.latest);
  assert.equal(proof.verdict, "verified-live");
  assert.equal(proof.recipeDigest, sha256(canonical(local.features[0].recipe)));
  assert.equal(proof.slowestFrameMs, 73);
  assert.equal(proof.errorCount, 1);
  assert.deepEqual(proof.labels, [
    { step: 1, label: "Submit follow-up", surface: "browser", result: "pass", fromMs: 2, toMs: 3 },
    { step: 2, label: "Step 2", surface: "browser", result: "pass", fromMs: 4, toMs: 5 },
  ]);
  assert.deepEqual(proof.moments.map(({ label, machine }) => [label, machine]), [
    ["composer.send", { load: 3.25, swapBytes: 32 * 1024 ** 2, thermal: "fair", memoryPressure: 1 }],
    ["Timing moment", { load: 2.5, swapBytes: 95.5 * 1024 ** 2 }],
    ["scenario-wall", { swapBytes: 0 }],
  ]);
  assert.equal(publication.proofs.find((proof) => proof.feature === blocked).prerequisite, "Prerequisite recorded");
  assertPrivacy(result, local);
});

test("explicit events publish only content-addressed event and measurement metadata", (t) => {
  const local = fixture(t);
  const result = preparePublication({ ...local.options, level: "events", allowRawFrames: true });
  const [attachment] = result.publication.attachments;
  assert.equal(result.publication.bundleId, local.bundleId);
  assert.equal(result.publication.attachments.length, 1);
  assert.equal(attachment.kind, "events");
  assert.equal(attachment.contentType, "application/json");
  const bytes = result.objects.get(attachment.digest);
  assert.equal(sha256(bytes), attachment.digest);
  assert.equal(result.report.objectBytes, attachment.bytes);
  assert.equal(result.report.objectCount, 1);
  assert.equal(result.report.rawFrameCount, 0);
  assert(!JSON.stringify(result.publication).includes(originalFrame));
  const { version, events, samples } = JSON.parse(Buffer.from(bytes).toString());
  assert.equal(version, 1);
  assert.deepEqual(events.map(({ kind }) => kind), ["action", "assertion", "action", "assertion", "page_text",
    "console_error", "timing", "transcript"]);
  assert.deepEqual(events[4], { seq: 5, step: 1, atMs: 6, kind: "page_text" });
  assert.deepEqual(samples, [
    { sample: 1, series: 1, step: 1, atMs: 10, unit: "frame_ms", value: 73 },
    { sample: 1, series: 2, step: null, atMs: 11, unit: "terminal_ms", value: 12 },
  ]);
  assertPrivacy(result, local);
});

test("explicitly consented frames have typed references, deduplicated bytes and a pixel warning", (t) => {
  const local = fixture(t);
  assert.throws(() => preparePublication({ ...local.options, level: "frames" }), /requires --allow-raw-frames/u);
  const result = preparePublication({ ...local.options, level: "frames", allowRawFrames: true });
  assert.equal(result.publication.bundleId, local.bundleId);
  assert.deepEqual(result.publication.attachments.slice(1), [
    { kind: "frame", digest: originalFrame, bytes: frame.length, contentType: "image/png", feature, step: 1, atMs: 12 },
    { kind: "frame", digest: originalFrame, bytes: frame.length, contentType: "image/png", feature: null, step: null, atMs: 14 },
  ]);
  assert.deepEqual(result.objects.get(originalFrame), frame);
  assert.equal(result.report.objectCount, 2);
  assert.equal(result.report.objectBytes, frame.length + result.publication.attachments[0].bytes);
  assert.equal(result.report.rawFrameCount, 2);
  assert.match(result.report.frameWarning, /pixels.*cannot be scanned/u);
  assertPrivacy(result, local);

  writeFileSync(blobPath(local.options.directory, originalFrame), Buffer.alloc(frame.length));
  assert.throws(() => preparePublication({ ...local.options, level: "frames", allowRawFrames: true }), /missing or corrupt/u);
  assert.equal(preparePublication({ ...local.options, level: "events" }).publication.bundleId, local.bundleId);
});

test("imported bundles prepare identically using only their stored public key", (t) => {
  const local = fixture(t);
  const imported = { root: join(local.options.root, "no-checkout"), directory: join(local.options.root, "imported"),
    run: local.options.run, keyFile: join(local.options.root, "absent.pem"), level: "frames", allowRawFrames: true };
  const store = new EvidenceStore(imported);
  try { assert.equal(importBundle(store, local.exportFile), local.bundleId); } finally { store.close(); }
  rmSync(local.options.keyFile);
  assert.deepEqual(preparePublication(imported), preparePublication({ ...local.options, level: "frames", allowRawFrames: true }));
  assert(!existsSync(imported.keyFile));
  assert(!existsSync(local.options.keyFile));
});

test("preparation rejects unsigned runs and a changed stored signature", (t) => {
  const local = fixture(t);
  const store = new EvidenceStore(local.options);
  try {
    store.start({ runId: "recording", features: local.features, stamp, skill: "fixture" });
    assert.throws(() => preparePublication({ ...local.options, run: "recording" }), /locally sealed/u);
    store.db.exec("DROP TRIGGER immutable_bundle_update");
    store.write("UPDATE run SET signature=? WHERE run_id=?", `${"A".repeat(86)}==`, local.options.run);
    assert.throws(() => preparePublication(local.options), /Invalid stored evidence bundle signature or manifest/u);
  } finally { store.close(); }
});

test("frame preparation enforces the byte limit on signed local references", (t) => {
  const local = fixture(t);
  const store = new EvidenceStore(local.options);
  const run = "oversize";
  try {
    store.start({ runId: run, features: local.features, stamp, skill: "fixture" });
    const oversizedFrame = Buffer.alloc(limits.frameBytes + 1);
    const digest = sha256(oversizedFrame);
    putBlob(local.options.directory, digest, oversizedFrame);
    store.insert("blob", { digest, raw_bytes: oversizedFrame.length, stored_bytes: oversizedFrame.length,
      media_type: "image/png", codec: "identity", local_state: "present", created_ns: 0 });
    store.insert("blob_ref", { run_key: store.run(run).run_key, role: "crop", kept_because: "manual", digest, mono_ns: 0 });
    store.seal(run);
  } finally { store.close(); }
  assert.equal(preparePublication({ ...local.options, run }).report.objectCount, 0);
  assert.throws(() => preparePublication({ ...local.options, run, level: "frames", allowRawFrames: true }), /byte limit/u);
});

test("explicit shared text redacts recognized credentials and personal identifiers", () => {
  const text = `Recorded a check for ${email}\nAuthorization: Bearer ${secret}\nCookie: ${cookie}\n` +
    `Used ${privatePath}\napi_key='synthetic short credential'\nCalled +1 (415) 555-0101`;
  const redacted = redactSharedText(text);
  assert.match(redacted, /^Recorded a check for \[redacted\]/u);
  for (const value of [email, secret, cookie, privatePath, "synthetic short credential", "555-0101"]) {
    assert(!redacted.includes(value));
  }
  assert.equal(redactSharedText(redacted), redacted);
  assert.equal(redactSharedText("Follow up on the draft tomorrow."), "Follow up on the draft tomorrow.");
});
