import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { applyEdits, modify, parse } from "jsonc-parser";
import { hostSkill } from "../dist/host-skill.js";
import { hosts } from "../dist/hosts.js";

const cli = realpathSync(fileURLToPath(new URL("../dist/cli.js", import.meta.url)));
const support = (...parts) => join("Library", "Application Support", ...parts);

function sandbox(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "blackbox-hosts-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };
  delete env.XDG_STATE_HOME;
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { env, cwd: home, encoding: "utf8" });
    return { code: result.status, out: result.stdout, err: result.stderr.split("\n").filter((line) => line && !/ExperimentalWarning|trace-warnings/.test(line)).join("\n") };
  };
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.code, 0, result.err);
    return result.out;
  };
  const put = (path, text) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  };
  const text = (path) => readFileSync(join(home, path), "utf8");
  return { home, env, run, ok, put, text };
}

function snapshot(root) {
  const entries = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const key = relative(root, path);
      if (key === join(".local", "state") || key === ".local") continue;
      if (statSync(path).isDirectory()) { entries[key] = "dir"; walk(path); }
      else entries[key] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(root);
  return entries;
}

const jsonEntry = (text, key) => key.reduce((node, part) => node?.[part], parse(text, [], { allowTrailingComma: true }))?.blackbox;
const expectServer = ({ command, args }) => {
  assert.equal(command, process.execPath);
  assert.deepEqual(args.slice(0, 3), [cli, "serve", "--stdio"]);
};

const cases = {
  "claude-code": {
    files: { ".claude.json": '{\n  "numStartups": 4,\n  "mcpServers": {\n    "other": {\n      "type": "stdio",\n      "command": "other"\n    }\n  },\n  "projects": {}\n}\n' },
    config: ".claude.json", skill: ".claude/skills",
    check: (text) => { const entry = jsonEntry(text, ["mcpServers"]); assert.equal(entry.type, "stdio"); expectServer(entry); assert.equal(parse(text).mcpServers.other.command, "other"); },
  },
  copilot: {
    files: { ".copilot/mcp-config.json": '{\n  "mcpServers": {\n    "playwright": {\n      "type": "local",\n      "command": "npx",\n      "args": ["@playwright/mcp@latest"],\n      "tools": ["*"]\n    }\n  }\n}\n' },
    config: ".copilot/mcp-config.json", skill: ".copilot/skills",
    check: (text) => { const entry = jsonEntry(text, ["mcpServers"]); assert.equal(entry.type, "local"); assert.deepEqual(entry.tools, ["*"]); expectServer(entry); },
  },
  codex: {
    files: { ".codex/config.toml": 'model = "gpt-6.2"\n\n[mcp_servers.other]\ncommand = "other"\n\n[profiles.fast]\nmodel = "x"\n' },
    config: ".codex/config.toml", skill: ".agents/skills",
    check: (text) => {
      assert.ok(text.startsWith('model = "gpt-6.2"\n\n[mcp_servers.other]\ncommand = "other"\n\n[profiles.fast]\nmodel = "x"\n\n'));
      assert.ok(text.endsWith(`[mcp_servers.blackbox]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(cli)}, "serve", "--stdio"]\n`));
    },
  },
  cursor: {
    files: { ".cursor/mcp.json": '{"mcpServers":{}}' },
    config: ".cursor/mcp.json", skill: ".cursor/skills",
    check: (text) => expectServer(jsonEntry(text, ["mcpServers"])),
  },
  opencode: {
    files: { ".config/opencode/opencode.json": '{\n  "$schema": "https://opencode.ai/config.json",\n  // keep this comment\n  "theme": "system"\n}\n' },
    config: ".config/opencode/opencode.json", skill: ".config/opencode/skills",
    check: (text) => {
      assert.match(text, /\/\/ keep this comment/);
      const entry = jsonEntry(text, ["mcp", "servers"]);
      assert.equal(entry.type, "local");
      assert.deepEqual(entry.command.slice(0, 4), [process.execPath, cli, "serve", "--stdio"]);
    },
  },
  antigravity: {
    files: { ".gemini/config/mcp_config.json": "" },
    config: ".gemini/config/mcp_config.json", skill: ".gemini/config/skills",
    check: (text) => expectServer(jsonEntry(text, ["mcpServers"])),
  },
  "gemini-cli": {
    files: { ".gemini/settings.json": '{\n  "theme": "Default",\n  "hooks": {}\n}\n' },
    config: ".gemini/settings.json", skill: ".gemini/skills",
    check: (text) => { expectServer(jsonEntry(text, ["mcpServers"])); assert.match(text, /"theme": "Default"/); },
  },
  "grok-build": {
    files: {},
    config: ".grok/config.toml", skill: ".grok/skills",
    check: (text) => assert.equal(text, `[mcp_servers.blackbox]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(cli)}, "serve", "--stdio"]\n`),
  },
  cline: {
    files: { [support("Code", "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json")]: '{\n  "mcpServers": {}\n}' },
    config: ".cline/data/settings/cline_mcp_settings.json", skill: ".cline/skills",
    extra: support("Code", "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"),
    check: (text) => { const entry = jsonEntry(text, ["mcpServers"]); assert.equal(entry.disabled, false); expectServer(entry); },
  },
  goose: {
    files: { ".config/goose/config.yaml": "GOOSE_PROVIDER: openai\nextensions:\n  developer:\n    bundled: true\n    enabled: true\n    name: developer\n    timeout: 300\n    type: builtin\nGOOSE_MODEL: gpt-6\n" },
    config: ".config/goose/config.yaml", skill: ".agents/skills",
    check: (text) => assert.equal(text, [
      "GOOSE_PROVIDER: openai", "extensions:", "  blackbox:", "    name: Blackbox", "    description: Read signed feature verification evidence",
      "    type: stdio", `    cmd: ${JSON.stringify(process.execPath)}`, "    args:", `      - ${JSON.stringify(cli)}`, '      - "serve"', '      - "--stdio"',
      "    envs: {}", "    env_keys: []", "    timeout: 300", "    enabled: true", "    bundled: null",
      "  developer:", "    bundled: true", "    enabled: true", "    name: developer", "    timeout: 300", "    type: builtin", "GOOSE_MODEL: gpt-6", "",
    ].join("\n")),
  },
  zed: {
    files: { ".config/zed/settings.json": '// Zed settings\n{\n  "theme": "One Dark", // inline note\n  "context_servers": {\n    "other": { "command": "x", "args": [] },\n  },\n}\n' },
    config: ".config/zed/settings.json", skill: ".agents/skills",
    check: (text) => {
      assert.match(text, /^\/\/ Zed settings\n/);
      assert.match(text, /"theme": "One Dark", \/\/ inline note/);
      const entry = jsonEntry(text, ["context_servers"]);
      assert.deepEqual(entry.env, {});
      expectServer(entry);
    },
  },
  amp: {
    files: { ".config/amp/settings.json": '{\n\t"amp.notifications.enabled": true\n}\n' },
    config: ".config/amp/settings.json", skill: ".config/amp/skills",
    check: (text) => { expectServer(jsonEntry(text, ["amp.mcpServers"])); assert.match(text, /\n\t"amp\.mcpServers": \{\n\t\t"blackbox"/); },
  },
  "claude-desktop": {
    files: { [support("Claude", "claude_desktop_config.json")]: '{\n  "mcpServers": {}\n}\n' },
    config: support("Claude", "claude_desktop_config.json"), root: true,
    check: (text) => { const entry = jsonEntry(text, ["mcpServers"]); expectServer(entry); assert.equal(entry.args[3], "--root"); },
  },
};

test("every ranked host has an adapter round-trip case", () => {
  assert.deepEqual(Object.keys(cases).sort(), hosts.map(({ id }) => id).sort());
  assert.deepEqual(hosts.map(({ rank }) => rank), hosts.map((_, index) => index + 1));
});

for (const [id, spec] of Object.entries(cases)) {
  test(`${id}: install writes MCP config and skill, uninstall restores every byte`, { skip: process.platform !== "darwin" && "fixture paths are macOS" }, (t) => {
    const box = sandbox(t);
    for (const [path, text] of Object.entries(spec.files)) box.put(path, text);
    const before = snapshot(box.home);
    const root = join(box.home, "repo");
    if (spec.root) {
      const refused = box.run("install", id);
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /Pass --root PATH/);
      assert.deepEqual(snapshot(box.home), before);
    }
    const args = spec.root ? ["install", id, "--root", root] : ["install", id];
    const planned = box.ok(...args, "--dry-run");
    assert.match(planned, new RegExp(`add MCP server "blackbox"`));
    assert.deepEqual(snapshot(box.home), before);

    box.ok(...args);
    spec.check(box.text(spec.config));
    if (spec.extra) spec.check(box.text(spec.extra));
    if (spec.skill) assert.equal(box.text(join(spec.skill, "blackbox-evidence", "SKILL.md")), hostSkill);
    const status = JSON.parse(box.ok("hosts", "--json")).find((row) => row.id === id);
    assert.equal(status.installed, true);
    assert.ok(status.targets.every(({ configured }) => configured === true));
    const written = snapshot(box.home);
    assert.match(box.ok(...args), /already installed/);
    assert.deepEqual(snapshot(box.home), written);

    const report = box.ok("uninstall", id);
    assert.doesNotMatch(report, /kept/);
    assert.deepEqual(snapshot(box.home), before);
    assert.equal(box.run("uninstall", id).code, 1);
  });
}

test("uninstall removes only the Blackbox entry when the host edited its config after install", { skip: process.platform !== "darwin" }, (t) => {
  const box = sandbox(t);
  box.put(".codex/config.toml", 'model = "a"\n');
  box.put(".config/zed/settings.json", '{\n  // theme\n  "theme": "One Dark"\n}\n');
  box.put(".config/goose/config.yaml", "extensions:\n  developer:\n    type: builtin\n");
  for (const id of ["codex", "zed", "goose"]) box.ok("install", id);

  box.put(".codex/config.toml", box.text(".codex/config.toml").replace('model = "a"', 'model = "b"') + '\n[mcp_servers.later]\ncommand = "later"\n');
  const zed = box.text(".config/zed/settings.json");
  box.put(".config/zed/settings.json", applyEdits(zed, modify(zed, ["vim_mode"], true, { formattingOptions: { insertSpaces: true, tabSize: 2 } })));
  box.put(".config/goose/config.yaml", box.text(".config/goose/config.yaml") + "GOOSE_MODEL: later\n");
  for (const id of ["codex", "zed", "goose"]) assert.match(box.ok("uninstall", id), /other edits were kept/);

  assert.equal(box.text(".codex/config.toml"), 'model = "b"\n\n[mcp_servers.later]\ncommand = "later"\n');
  const settings = box.text(".config/zed/settings.json");
  assert.match(settings, /\/\/ theme/);
  assert.deepEqual(parse(settings), { theme: "One Dark", context_servers: {}, vim_mode: true });
  assert.equal(box.text(".config/goose/config.yaml"), "extensions:\n  developer:\n    type: builtin\nGOOSE_MODEL: later\n");
});

test("install refuses an existing blackbox entry or a foreign skill and writes nothing", { skip: process.platform !== "darwin" }, (t) => {
  const box = sandbox(t);
  box.put(".cursor/mcp.json", '{ "mcpServers": { "blackbox": { "command": "mine" } } }\n');
  box.put(".codex/config.toml", '[mcp_servers."blackbox"]\ncommand = "mine"\n');
  box.put(".gemini/skills/blackbox-evidence/SKILL.md", "my own skill\n");
  box.put(".gemini/settings.json", "{}\n");
  box.put(".config/goose/config.yaml", "extensions: {}\n");
  const before = snapshot(box.home);
  for (const [id, message] of [["cursor", /already has a "blackbox" entry/], ["codex", /already has a "blackbox" entry/],
    ["gemini-cli", /was not written by Blackbox/], ["goose", /flow style/]]) {
    const result = box.run("install", id);
    assert.equal(result.code, 1, id);
    assert.match(result.err, message);
  }
  assert.deepEqual(snapshot(box.home), before);
  assert.equal(existsSync(join(box.home, ".local", "state", "blackbox", "hosts")), false);
});

test("hosts that share a skill folder keep it until the last one is uninstalled", { skip: process.platform !== "darwin" }, (t) => {
  const box = sandbox(t);
  const skill = ".agents/skills/blackbox-evidence/SKILL.md";
  box.put(".agents/skills/other/SKILL.md", "x\n");
  box.ok("install", "codex");
  box.ok("install", "zed");
  assert.match(box.ok("uninstall", "codex"), /also used by zed/);
  assert.equal(box.text(skill), hostSkill);
  box.ok("uninstall", "zed");
  assert.equal(existsSync(join(box.home, skill)), false);
  assert.equal(existsSync(join(box.home, ".agents/skills/other/SKILL.md")), true);
});

test("the server entry an adapter writes starts and its text and structured result say what was shown", async (t) => {
  const box = sandbox(t);
  const root = join(box.home, "repo");
  const { feature, commit, instance } = JSON.parse(readFileSync(new URL("./fixtures/desktop-views.json", import.meta.url), "utf8"))
    .find(({ model }) => model.kind === "ProofCard").model;
  mkdirSync(join(root, "app"), { recursive: true });
  cpSync(fileURLToPath(new URL("./fixtures/proof.md", import.meta.url)), join(root, "map/composer.md"), { recursive: true });
  writeFileSync(join(root, "app/composer.txt"), "Fixture source\n");
  writeFileSync(join(root, "doctor.json"), JSON.stringify({
    instanceId: instance, appVersion: "1.0.0", buildCommit: commit, worktreeDirty: false,
    sourceFingerprint: "a".repeat(64), dataDirDigest: "b".repeat(64), doctor: { healthy: true, checks: [{ name: "fixture", status: "pass" }] },
  }));
  const record = (...args) => execFileSync(process.execPath, [cli, ...args, "--root", root],
    { env: { ...box.env, XDG_STATE_HOME: join(box.home, "state") }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  record("map", "sync", "map");
  record("run", "start", "--run", "adapter", "--doctor", join(root, "doctor.json"));
  record("verdict", "source-only", "--run", "adapter", "--feature", feature, "--reason", "Synthetic adapter proof");
  record("seal", "--run", "adapter");

  box.ok("install", "cursor", "--root", root);
  const entry = jsonEntry(box.text(".cursor/mcp.json"), ["mcpServers"]);
  const show = async (extra) => {
    const client = new Client({ name: "adapter-test", version: "1.0.0" });
    try {
      await client.connect(new StdioClientTransport({ command: entry.command, args: [...entry.args, ...extra], env: box.env, stderr: "ignore" }));
      const { tools } = await client.listTools();
      assert.ok(tools.some(({ name }) => name === "evidence_status"));
      const result = await client.callTool({ name: "evidence_show_proof", arguments: { proof: feature } });
      assert.equal(result.structuredContent.shown, result.content[0].text.split("\n").at(-1));
      return result.content[0].text;
    } finally { await client.close(); }
  };
  const detail = record("show", feature).trimEnd();
  assert.equal(await show([]), `${detail}\nText proof.`);
  assert.match(await show(["--shown", "mod"]), /Proof available in the Blackbox pane\.$/);
});
