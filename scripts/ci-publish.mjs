import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { EvidenceStore, loadFeatureMap, sha256 } from "../dist/index.js";
import { HubClient } from "../dist/sync-client.js";
import { publicationSchema } from "../dist/sync-protocol.js";
import { preparePublication } from "../dist/sync-scrub.js";

class CiPublishError extends Error {}

const feature = "composer#send-follow-up";
const { values } = parseArgs({ options: {
  origin: { type: "string" }, audience: { type: "string" }, "dry-run": { type: "boolean" },
  "write-publication": { type: "string" }, publication: { type: "string" },
} });

function verifyFixture(commit, root) {
  const directory = join(root, "evidence");
  const run = `synthetic-pr-${commit.slice(0, 12)}`;
  const map = join(root, "map");
  const app = join(root, "app");
  mkdirSync(map);
  mkdirSync(app);
  cpSync(new URL("../test/fixtures/proof.md", import.meta.url), join(map, "composer.md"));
  const source = join(app, "composer.txt");
  writeFileSync(source, "Synthetic follow-up fixture\n");
  const observations = join(root, "synthetic-thread.json");
  const store = new EvidenceStore({ root, directory, keyFile: join(root, "fixture-key.pem") });
  try {
    assert.equal(readFileSync(source, "utf8"), "Synthetic follow-up fixture\n");
    store.start({ runId: run, skill: "synthetic-ci-acceptance", features: loadFeatureMap(root, "map"), stamp: {
      instanceId: run, appVersion: "synthetic-ci", buildCommit: commit, worktreeDirty: false,
      sourceFingerprint: sha256(readFileSync(source)), dataDirDigest: sha256(root),
      doctor: { healthy: true, checks: [{ name: "Read synthetic fixture source", status: "pass" }] },
    } });
    store.append(run, [{ kind: "begin", stepNo: 1, featureId: feature, recipeStepId: "submit", surface: "cli",
      intent: "Read a synthetic follow-up after reload", action: "Write and reopen a private JSON fixture",
      expected: "Exactly one synthetic follow-up survives the read-back" }]);
    const expected = ["Synthetic follow-up"];
    writeFileSync(observations, JSON.stringify(expected), { mode: 0o600, flag: "wx" });
    assert.deepEqual(JSON.parse(readFileSync(observations, "utf8")), expected);
    store.append(run, [{ kind: "observe", stepNo: 1, result: "pass", observed: "Read back one synthetic follow-up" },
      { kind: "verdict", featureId: feature, state: "verified-live" }]);
    store.seal(run);
  } finally { store.close(); }
  return preparePublication({ root, directory, run, level: "verdict" });
}

async function obtainToken(origin, audience) {
  const requestTarget = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestToken || !requestTarget || !URL.canParse(requestTarget)) {
    throw new CiPublishError("GitHub Actions OIDC credentials are unavailable");
  }
  const requestUrl = new URL(requestTarget);
  if (requestUrl.protocol !== "https:" || !/(^|\.)actions\.githubusercontent\.com$/u.test(requestUrl.hostname)) {
    throw new CiPublishError("GitHub Actions OIDC endpoint did not match the expected host");
  }
  requestUrl.searchParams.set("audience", audience);
  const asserted = await fetch(requestUrl, { redirect: "error", headers: { Authorization: `Bearer ${requestToken}` } });
  if (!asserted.ok) throw new CiPublishError(`GitHub Actions OIDC authorization returned HTTP ${asserted.status}`);
  const { value: assertion } = await asserted.json();
  if (typeof assertion !== "string") throw new CiPublishError("GitHub returned an invalid OIDC assertion");
  const exchange = await fetch(new URL("/auth/github/exchange", origin), {
    redirect: "error", method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ assertion }),
  });
  if (!exchange.ok) {
    const claims = JSON.parse(Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString("utf8"));
    const fields = ["event_name", "repository_id", "repository_owner_id", "ref", "workflow_ref", "job_workflow_ref", "job_workflow_sha"];
    const context = Object.fromEntries(fields.map((field) => [field, /^[a-zA-Z0-9._/@-]{1,240}$/u.test(claims[field] ?? "") ? claims[field] : null]));
    process.stderr.write(`GitHub workflow identity ${JSON.stringify(context)}\n`);
    throw new CiPublishError(`Blackbox rejected the Actions identity with HTTP ${exchange.status}`);
  }
  const { access_token, token_type, expires_in } = await exchange.json();
  if (typeof access_token !== "string" || token_type !== "Bearer" || !Number.isInteger(expires_in) || expires_in > 300 || expires_in < 1) {
    throw new CiPublishError("Blackbox returned an invalid CI session");
  }
  return access_token;
}

async function run() {
  const commit = process.env.GITHUB_SHA ?? (values["dry-run"] ? "a".repeat(40) : "");
  assert.match(commit, /^[a-f0-9]{40}$/u);
  if (values["write-publication"] && (!values["dry-run"] || values.publication)) {
    throw new Error("Publication preparation requires a dry run and a fresh output file");
  }
  if (!values["dry-run"] && !values.publication) {
    throw new Error("Supply the publication verified by the CI attestation step");
  }
  const root = mkdtempSync(join(tmpdir(), "evidence-ci-fixture-"));
  try {
    let publication;
    if (values.publication) {
      const bytes = readFileSync(values.publication, "utf8");
      publication = publicationSchema.parse(JSON.parse(bytes));
      assert.equal(JSON.stringify(publication), bytes, "Publication bytes must match the verified CI artifact");
    } else {
      const prepared = verifyFixture(commit, root);
      publication = prepared.publication;
      process.stderr.write(`Scrub report\n${JSON.stringify(prepared.report)}\n`);
    }
    assert.equal(publication.attachments.length, 0);
    assert.equal(publication.proofs.length, 1);
    assert.equal(publication.proofs[0].feature, feature);
    assert.equal(publication.proofs[0].commit, commit);
    assert.equal(publication.proofs[0].verdict, "verified-live");
    if (values["dry-run"]) {
      if (values["write-publication"]) {
        writeFileSync(values["write-publication"], JSON.stringify(publication), { mode: 0o600, flag: "wx" });
      }
      process.stdout.write(`Synthetic proof checked locally for ${commit}\n`);
      return;
    }
    const origin = new URL(values.origin);
    if (!values.audience || origin.protocol !== "https:" || origin.href !== origin.origin + "/") {
      throw new Error("Use the configured HTTPS origin and Actions audience");
    }
    const token = await obtainToken(origin, values.audience);
    const client = new HubClient({ url: origin.origin, token });
    const receipt = await client.commit(publication).catch((error) => {
      const status = Number.isInteger(error?.status) ? ` with HTTP ${error.status}` : "";
      throw new CiPublishError(`Blackbox publication failed${status}`);
    });
    assert.equal(receipt.id, publication.bundleId);
    process.stdout.write(`Accepted bundle ${receipt.id} at ${receipt.position}\n`);
    if (process.env.GITHUB_EVENT_NAME !== "pull_request") return;
    const comment = await fetch(new URL("/v1/pr-comments", origin), {
      redirect: "error", method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ bundleId: receipt.id }),
    });
    if (!comment.ok) throw new Error("The PR comment was not confirmed. Reconcile its App marker before retrying.");
    const result = await comment.json();
    assert(Number.isSafeInteger(result.commentId) && result.commentId > 0);
    process.stdout.write(`Verified PR comment ${result.commentId} (${result.action})\n`);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

try { await run(); } catch (error) {
  const message = error instanceof CiPublishError ? error.message : "Synthetic CI evidence publishing failed";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
