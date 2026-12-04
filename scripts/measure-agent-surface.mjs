import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const before = process.argv[2];
if (!before) throw new Error("Usage: node scripts/measure-agent-surface.mjs BASELINE_CHECKOUT");
const after = fileURLToPath(new URL("..", import.meta.url));
const feature = "composer#send-follow-up";
const recipe = readFileSync(new URL("../test/fixtures/proof.md", import.meta.url));
const stamp = {
  instanceId: "benchmark", appVersion: "1", buildCommit: "a".repeat(40), worktreeDirty: false,
  sourceFingerprint: "benchmark", dataDirDigest: "b".repeat(64),
  doctor: { healthy: true, checks: [{ name: "App opened", status: "pass" }] },
};

async function measure(checkout, compact) {
  const root = mkdtempSync(join(tmpdir(), "blackbox-agent-bench-"));
  const cli = resolve(checkout, "dist/cli.js");
  const env = { ...process.env, EVIDENCE_KEY_FILE: join(root, "device.pem"), EVIDENCE_ROOT: root };
  if (compact) env.BLACKBOX_OUTPUT = "compact";
  else delete env.BLACKBOX_OUTPUT;
  const client = new Client({ name: "agent-surface-measurement", version: "1" });
  try {
    mkdirSync(join(root, "map"));
    mkdirSync(join(root, "app"));
    writeFileSync(join(root, "map", "composer.md"), recipe);
    writeFileSync(join(root, "app", "composer.txt"), "Synthetic composer");
    writeFileSync(join(root, "stamp.json"), JSON.stringify(stamp));
    const run = (...args) => {
      const result = spawnSync(process.execPath, ["--no-warnings", cli, ...args], { cwd: root, env, encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr);
      return { command: "blackbox " + args.map((word) => /[\s#]/u.test(word) ? JSON.stringify(word) : word).join(" "),
        output: result.stdout.trim() };
    };
    run("map", "sync", "map");
    const loop = [
      run("run", "start", "--doctor", "stamp.json", "--run", "r1"),
      run("step", "begin", "--feature", feature, "--surface", "browser", "--intent", "Send follow-up", "--expect", "Message survives reload"),
      run("observe", "--got", "Message survived reload", "--result", "pass"),
      run("verdict", "verified-live", "--feature", feature),
      run("seal"),
      run("show", feature),
      ...(compact ? [run("verify", "r1")] : [run("export", "r1", "proof.aeb"), run("import", "proof.aeb", "--store", "checked")]),
    ];
    if (compact) loop.unshift({ command: "export BLACKBOX_OUTPUT=compact", output: "" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--no-warnings", cli, "serve", "--stdio", "--root", root], stderr: "ignore",
    }));
    const tools = (await client.listTools()).tools;
    const status = await client.callTool({ name: "evidence_status", arguments: { proof: feature } });
    const show = await client.callTool({ name: "evidence_show_proof", arguments: { proof: feature } });
    return {
      manifest: JSON.stringify(tools),
      skills: readFileSync(resolve(checkout, "plugins/portable/skills/evidence-read/SKILL.md"), "utf8") +
        readFileSync(resolve(checkout, "plugins/portable/skills/evidence-record/SKILL.md"), "utf8"),
      installedSkill: (await import(pathToFileURL(resolve(checkout, "dist/host-skill.js")).href)).hostSkill,
      loop,
      status: JSON.stringify(status),
      show: JSON.stringify(show),
    };
  } finally {
    await client.close();
    rmSync(root, { force: true, recursive: true });
  }
}

const trials = Number(process.env.BLACKBOX_BENCH_TRIALS ?? 3);
if (!Number.isInteger(trials) || trials < 1 || trials > 10) throw new Error("Use 1–10 trials");
const results = [];
for (let trial = 0; trial < trials; trial++) {
  const [old, current] = await Promise.all([measure(before, false), measure(after, true)]);
  results.push({ before: old, after: current });
}
process.stdout.write(JSON.stringify(results) + "\n");
