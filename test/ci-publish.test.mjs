import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/ci-publish.mjs", import.meta.url));

test("CI prepares a scrubbed artifact and requires its exact bytes and commit for publishing", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "blackbox-ci-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const publication = join(directory, "publication.json");
  const run = (args, commit = "a".repeat(40)) => spawnSync(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH, GITHUB_SHA: commit }, encoding: "utf8", timeout: 10_000,
  });

  const prepared = run(["--dry-run", "--write-publication", publication]);
  assert.equal(prepared.status, 0, prepared.stderr);
  const bytes = readFileSync(publication, "utf8");
  const artifact = JSON.parse(bytes);
  assert.deepEqual(artifact.attachments, []);
  assert.equal(artifact.proofs[0].commit, "a".repeat(40));
  assert.equal(run(["--dry-run", "--publication", publication]).status, 0);
  assert.equal(run(["--dry-run", "--publication", publication], "b".repeat(40)).status, 1);
  writeFileSync(publication, bytes + "\n");
  assert.equal(run(["--dry-run", "--publication", publication]).status, 1);
  assert.equal(run(["--dry-run", "--write-publication", publication]).status, 1);
  assert.equal(run([]).status, 1);
});
