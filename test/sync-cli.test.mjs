import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { blobPath, EvidenceStore, loadFeatureMap, sha256 } from "../dist/index.js";
import { serveHub } from "../dist/sync-http.js";
import { SqliteHubStore } from "../dist/sync-sqlite.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const map = new URL("./fixtures/proof.md", import.meta.url);
const feature = "composer#send-follow-up";
const commit = "f".repeat(40);
const scope = { organization: "fixture", project: "verification" };

test("CLI publishes a sealed run, reads a fresh replica offline, and fetches an attachment on demand", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "evidence-sync-cli-"));
  const directory = join(root, "writer");
  const replica = join(root, "reader");
  const fresh = join(root, "fresh");
  const hubDir = join(root, "hub");
  const config = join(root, "tokens.json");
  const writerTokenFile = join(root, "writer.token");
  const readerTokenFile = join(root, "reader.token");
  const otherTokenFile = join(root, "other.token");
  const credentials = [
    { ...scope, file: writerTokenFile, access: "write" },
    { ...scope, file: readerTokenFile, access: "read" },
    { ...scope, file: otherTokenFile, project: "other", access: "read" },
  ].map(({ file, ...credential }) => {
    const token = randomBytes(32).toString("base64url");
    writeFileSync(file, token + "\n", { mode: 0o600 });
    return { ...credential, token };
  });
  writeFileSync(config, JSON.stringify(credentials), { mode: 0o600 });
  mkdirSync(join(root, "map"));
  mkdirSync(join(root, "app"));
  writeFileSync(join(root, "map", "composer.md"), readFileSync(map));
  writeFileSync(join(root, "app", "composer.txt"), "Fixture source\n");
  const store = new EvidenceStore({ root, directory, keyFile: join(root, "device.pem") });
  const hubStore = new SqliteHubStore(hubDir);
  let hub;
  t.after(async () => {
    await hub?.close();
    hubStore.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  hub = await serveHub({ store: hubStore, directory: hubDir, tokenFile: config });
  const command = async (storeDir, args) => {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args, "--root", root, "--store", storeDir, "--json"]);
    return { value: JSON.parse(stdout), stderr };
  };
  const features = loadFeatureMap(root, "map");
  function seal(runId, label) {
    store.start({ runId, features, skill: "fixture", captureLevel: "events", stamp: {
      instanceId: "sync-instance", appVersion: "1", buildCommit: commit, worktreeDirty: false,
      sourceFingerprint: sha256("source"), dataDirDigest: sha256("directory"),
      doctor: { healthy: true, checks: [{ name: "fixture", status: "pass" }] },
    } });
    store.append(runId, [
      { kind: "begin", stepNo: 1, featureId: feature, recipeStepId: "submit", surface: "browser",
        intent: label, action: "password=secret-fixture-value", expected: "One message" },
      { kind: "observe", stepNo: 1, observed: "Synthetic action passed", result: "pass" },
      { kind: "verdict", featureId: feature, state: "verified-live" },
    ]);
    return store.seal(runId);
  }

  const first = seal("first", "Submit follow-up");
  const preview = await command(directory, ["publish", "first", "--dry-run"]);
  assert.equal(preview.value.bundle, first);
  assert.equal(preview.value.report.objectCount, 0);
  assert.doesNotMatch(preview.stderr, /secret-fixture-value/);
  assert.equal(await hubStore.currentPosition(scope), 0);

  await command(directory, ["remote", "add", "team", hub.url]);
  await command(replica, ["remote", "add", "team", hub.url]);
  const push = (run, level) => command(directory, ["publish", run, "--level", level, "--token-file", writerTokenFile]);
  const pull = (path, tokenFile = readerTokenFile) => command(path, ["pull", "--token-file", tokenFile]);
  const one = await push("first", "verdict");
  assert.equal(one.value.position, 1);
  assert.deepEqual((await push("first", "verdict")).value, one.value);
  assert.equal((await pull(replica)).value.snapshotProofs, 1);
  assert.equal((await command(replica, ["status", feature])).value.bundle, first);
  await assert.rejects(pull(replica, otherTokenFile), /bound to a different organizational project/);
  assert.equal((await command(replica, ["status", feature])).value.bundle, first);

  const latest = seal("second", "Read after reload");
  assert.equal(store.one("SELECT state FROM outbox WHERE remote_id='team' AND item_id=?", latest)?.state, "queued");
  const two = await push("second", "events");
  assert.equal(two.value.position, 2);
  assert.equal(store.one("SELECT state FROM outbox WHERE remote_id='team' AND item_id=?", latest)?.state, "accepted");
  assert.equal((await pull(replica)).value.entries, 1);
  const offline = await command(replica, ["status", feature]);
  assert.equal(offline.value.bundle, latest);
  assert.equal(offline.value.commit, commit);
  assert.equal(offline.value.verdict, "verified-live");
  assert.match(offline.value.instance, /^[a-f0-9]{64}$/u);
  assert.notEqual(offline.value.instance, "sync-instance");

  await command(fresh, ["remote", "add", "team", hub.url]);
  assert.deepEqual((await pull(fresh)).value, { position: 2, snapshotProofs: 1, entries: 0 });
  const view = (await command(fresh, ["show", feature, "--remote", "team"])).value;
  assert.equal(view.receipt.id, latest);
  assert.equal(view.proof.labels[0].label, "Read after reload");
  const { digest } = view.attachments.find(({ kind }) => kind === "events");
  assert.equal(existsSync(blobPath(fresh, digest)), false);
  const output = join(root, "events.json");
  assert.equal((await command(fresh, ["fetch", digest, output, "--token-file", readerTokenFile])).value.cached, false);
  assert.equal(sha256(readFileSync(output)), digest);
  assert.doesNotMatch(readFileSync(output, "utf8"), /secret-fixture-value/);
  assert.equal((await command(fresh, ["fetch", digest, join(root, "cached.json")])).value.cached, true);
});
