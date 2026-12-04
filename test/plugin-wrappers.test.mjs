import assert from "node:assert/strict";
import { execFileSync as exec } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { register } from "../plugins/claude-code/hooks/register.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const fixtures = json(join(repo, "test/fixtures/desktop-views.json"));
const [proof, timeline, freshness] = ["ProofCard", "Timeline", "FreshnessMap"]
  .map((kind) => fixtures.find((entry) => entry.model.kind === kind));
const toolName = (name) => "mcp__plugin_agent-evidence_agent-evidence__evidence_show_" + name;
const models = { [toolName("proof")]: timeline.model, [toolName("freshness")]: freshness.model };

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "evidence-wrappers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function treeHarness() {
  const hooks = new Map();
  const opened = [];
  const fallback = { type: "native" };
  const api = { ui: {
    invalidate() {},
    open(args) { opened.push(args); },
    resolve() {
      return Object.fromEntries(["Box", "Text", "Button", "Svg"].map((type) => [type, (props) => ({ type, ...props })]));
    },
  } };
  register((event, filter, hook) => hooks.set(event + ":" + (filter.component ?? filter.tool), hook));
  return {
    opened, fallback,
    async tool(tool, output, id) {
      const result = { result: output };
      assert.equal(await hooks.get("tool.call:" + tool)(api, { tool, tool_use_id: id }, () => result), result);
    },
    render(component, surface, props, requestId) {
      return hooks.get("ui.render:" + component)(api, { component, surface, props, requestId }, () => fallback);
    },
  };
}

const elements = (root) => [root, ...(root.children ?? []).filter((child) => typeof child === "object").flatMap(elements)];
const renderedText = (tree) => elements(tree).filter((node) => node.type === "Text").flatMap((node) => node.children).join("\n");

test("Claude Code mod renders the shared proof, timeline and freshness fixture on reload", async () => {
  for (const surface of ["desktop", "terminal"]) {
    const host = treeHarness();
    const renderResult = (tool, id, extra = {}) => host.render("ToolResult", surface, { tool, tool_use_id: id, ...extra }, id);
    const renderPane = () => host.render("Pane", surface, { bodyColumns: 32 }, "agent-evidence");

    await host.tool(toolName("proof"), { content: [], structuredContent: timeline.model }, "proof");
    const card = renderResult(toolName("proof"), "proof");
    assert.match(renderedText(card), /Verified with issues[\s\S]*134 ms over the 50 ms budget/);
    assert.doesNotMatch(renderedText(card), /Build |a1c9e4f/);
    const actions = elements(card).filter((node) => node.type === "Button");
    assert.deepEqual(actions.map(({ label }) => label), ["See issue proof", "Show steps"]);
    const [openTimeline, showSteps] = actions;
    await openTimeline.onPress();
    assert.deepEqual(host.opened.at(-1), { id: "agent-evidence", title: "Timeline" });
    const pane = renderPane();
    assert.match(renderedText(pane), /Verified with issues[\s\S]*Reload and read back/);
    assert.doesNotMatch(renderedText(pane), /bytes|load 3/);
    assert.match(renderedText(pane), /184 ms at 2\.50 s · over budget/);
    if (surface === "desktop") assert.match(elements(pane).find((node) => node.type === "Svg").alt, /50 ms budget/);
    else assert.match(renderedText(pane), /[▁-█]/u);
    await elements(pane).find((node) => node.key === "next-sample").onPress();
    assert.match(renderedText(renderPane()), /17 ms at 3\.00 s/);
    await showSteps.onPress();
    assert.match(renderedText(renderPane()), /Reload and read back/);
    assert.doesNotMatch(renderedText(renderPane()), /Frame times/);
    assert.equal(renderResult(toolName("proof"), "proof", { isExpanded: true }), host.fallback);
    assert.equal(renderResult(toolName("proof"), "proof", { isErrored: true }), host.fallback);
    assert.equal(renderResult(toolName("proof"), "other", { output: "plain fallback" }), host.fallback);

    const summary = renderResult(toolName("freshness"), "freshness", {
      output: [{ type: "text", text: JSON.stringify(freshness.model) }],
    });
    await elements(summary).find((node) => node.key === "open-freshness").onPress();
    assert.match(renderedText(renderPane()), /Results · Stale/);
    for (const state of ["Fresh", "Stale", "Source only", "Blocked", "Failed"]) {
      assert.ok(renderedText(renderPane()).includes(" · " + state), state);
    }
  }
});

test("Claude Code adds actionable evidence to a collapsed terminal MCP group", async () => {
  const host = treeHarness();
  const proofTool = toolName("proof");
  const freshnessTool = toolName("freshness");
  await host.tool(proofTool, JSON.stringify(timeline.model), "proof-a");
  await host.tool(proofTool, JSON.stringify(timeline.model), "proof-b");
  await host.tool(freshnessTool, JSON.stringify(freshness.model), "fresh");
  const calls = [
    { tool: proofTool, tool_use_id: "proof-a" },
    { tool: "mcp__unrelated__tool", tool_use_id: "proof-b" },
    { tool: proofTool, tool_use_id: "proof-b" },
    { tool: freshnessTool, tool_use_id: "fresh" },
  ];
  const props = { calls, isCallsOnly: true, isExpanded: false };
  const group = (extra = {}, surface = "terminal") =>
    host.render("ToolGroup", surface, { ...props, ...extra }, "group");
  const tree = await group();
  assert.equal(tree.children[0], host.fallback);
  assert.match(renderedText(tree), /134 ms over the 50 ms budget/);
  const buttons = elements(tree).filter((node) => node.type === "Button");
  assert.deepEqual(buttons.map(({ label }) => label),
    ["See issue proof", "Show steps", "See issue proof", "Show steps", "Open freshness map"]);
  assert.equal(new Set(buttons.map(({ key }) => key)).size, buttons.length);
  const renderPane = () => host.render("Pane", "terminal", { bodyColumns: 32 }, "agent-evidence");
  await buttons[0].onPress();
  assert.match(renderedText(renderPane()), /[▁-█].*\n.*184 ms at 2\.50 s/u);
  await buttons[1].onPress();
  assert.match(renderedText(renderPane()), /Reload and read back/);
  assert.doesNotMatch(renderedText(renderPane()), /Frame times/);
  await buttons[4].onPress();
  assert.match(renderedText(renderPane()), /Results · Stale/);

  assert.equal(await group({ isExpanded: true }), host.fallback);
  assert.equal(await group({ isCallsOnly: false }), host.fallback);
  assert.equal(await group({}, "desktop"), host.fallback);
  assert.equal(await group({}, "vscode"), host.fallback);
  assert.equal(await group({ calls: [
    calls[1],
    { ...calls[0], isErrored: true },
    { ...calls[0], isInterrupted: true },
    { ...calls[0], isRunning: true },
    { ...calls[0], tool_use_id: "uncached", output: "Plain text" },
  ] }), host.fallback);
});

test("installed Claude Code validates and renders the mod offline", {
  skip: process.env.AGENT_EVIDENCE_TEST_CLAUDE !== "1" && "Set AGENT_EVIDENCE_TEST_CLAUDE=1 on macOS with Claude Code installed",
}, (t) => {
  const root = temp(t);
  const plugin = join(root, "agent-evidence");
  cpSync(join(repo, "plugins/claude-code"), plugin, { recursive: true });
  writeFileSync(join(plugin, "evidence.test.ts"), `
    import { test } from "claude-code/testing";
    const models = ${JSON.stringify(models)};
    const common = {
      plugin: "agent-evidence",
      viewport: { columns: 100, rows: 40 },
    } as const;
    test("synthetic tools draw cards, charts and freshness", async ($, on) => {
      on("tool.call", ($, e) => ({ result: { content: [], structuredContent: models[e.tool] } }));
      on("ui.open", () => ({ value: { isPlaced: true } }));
      for (const surface of ["terminal", "desktop", "vscode"] as const) {
        const found = async (mount, selector) => {
          const element = await mount.find(selector);
          if (!element) throw new Error(surface + " did not draw " + (selector.key ?? selector.text ?? selector.type));
          return element;
        };
        const tool = ${JSON.stringify(toolName("proof"))};
        const id = "fixture-" + surface;
        await $.tool.call({ tool, proof: "fixture-follow-up", tool_use_id: id });
        if (surface === "terminal") {
          const group = await $.ui.mount({
            ...common, surface, component: "ToolGroup", requestId: "group",
            props: {
              calls: [{ tool, tool_use_id: id, input: {}, isRunning: false, isErrored: false, isInterrupted: false }],
              isActive: false, isExpanded: false, isCallsOnly: true,
            },
          });
          await found(group, { type: "Text", text: /134 ms over the 50 ms budget/ });
          await group.press({ key: "open-timeline-0" });
          await group.unmount();
        }
        const card = await $.ui.mount({
          ...common, surface, component: "ToolResult", requestId: id,
          props: { tool, tool_use_id: id, output: undefined, isErrored: false, isExpanded: false },
        });
        await found(card, { type: "Text", text: /134 ms over the 50 ms budget/ });
        await card.press({ key: "open-timeline" });
        const pane = await $.ui.mount({
          ...common, surface, component: "Pane", requestId: "agent-evidence",
          props: { title: "Timeline", isFocused: true, bodyColumns: 32, placement: "inline", scroll: { offset: 0, bodyRows: 12 }, view: {} },
        });
        await found(pane, { type: "Text", text: /184 ms at 2\.50 s/ });
        await found(pane, { type: "Text", text: /Reload and read back/ });
        if (surface === "terminal") await found(pane, { type: "Text", text: /[▁-█]/u });
        else {
          const chart = await found(pane, { type: "Svg" });
          if (!chart.props.alt.includes("50 ms budget")) throw new Error("Missing chart description");
        }
        await pane.press({ key: "next-sample" });
        await found(pane, { type: "Text", text: /17 ms at 3\.00 s/ });
        await card.unmount();

        const freshTool = ${JSON.stringify(toolName("freshness"))};
        const fresh = await $.ui.mount({
          ...common, surface, component: "ToolResult", requestId: "fresh-" + surface,
          props: { tool: freshTool, tool_use_id: "fresh-" + surface, output: { structuredContent: models[freshTool] }, isErrored: false, isExpanded: false },
        });
        await fresh.press({ key: "open-freshness" });
        for (const value of ${JSON.stringify(["Results · Stale", "1 file changed"])}) {
          await found(pane, { type: "Text", text: new RegExp(value) });
        }
        await fresh.unmount();
        await pane.unmount();
      }
    });
  `);
  const home = join(root, "home");
  mkdirSync(home);
  const claude = (...args) => {
    try {
      return exec("/usr/bin/sandbox-exec", [
        "-p", "(version 1) (allow default) (deny network*)", "claude", ...args,
      ], {
        cwd: root, encoding: "utf8", timeout: 20_000,
        env: {
          PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"),
          XDG_CONFIG_HOME: join(home, "config"), DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      });
    } catch (error) {
      throw new Error([error.message, error.stdout].filter(Boolean).join("\n"));
    }
  };
  t.diagnostic(claude("--version").trim());
  assert.match(claude("plugin", "validate", plugin, "--strict"), /Validation passed/);
  const result = claude("plugin", "test", plugin);
  assert.match(result, /1 pass/);
  t.diagnostic(result.trim());
});

test("packaged wrappers execute the same offline CLI and unpack the MCP Apps resource", { timeout: 60_000 }, async (t) => {
  const root = temp(t);
  const output = join(root, "desktop packages");
  const working = join(root, "fixture repository");
  mkdirSync(working);
  exec(process.execPath, [join(repo, "scripts/package-desktop-extension.mjs"), output, working], { encoding: "utf8", timeout: 30_000 });
  const archive = join(output, "blackbox.mcpb");
  const unpacked = join(root, "unpacked extension");
  mkdirSync(unpacked);
  exec("unzip", ["-tq", archive]);
  exec("unzip", ["-q", archive, "-d", unpacked]);

  const portable = join(output, "portable");
  const claude = join(output, "claude-code");
  const manifest = json(join(unpacked, "manifest.json"));
  const source = json(join(repo, "package.json"));
  assert.equal(manifest.manifest_version, "0.3");
  assert.equal(source.name, "@juanbermudez/blackbox");
  assert.equal(source.publishConfig.access, "public");
  assert.deepEqual(source.bin, { blackbox: "dist/cli.js", evidence: "dist/cli.js" });
  assert.equal(manifest.name, "agent-evidence");
  assert.equal(manifest.display_name, "Blackbox");
  assert.deepEqual(readFileSync(join(unpacked, manifest.icon)), readFileSync(join(repo, "assets/flight-case.png")));
  assert.equal(manifest.version, source.version);
  assert.equal(manifest.server.type, "node");
  assert.equal(manifest.compatibility.runtimes.node, source.engines.node);
  assert.equal(manifest.user_config.repository.type, "directory");
  assert.equal(manifest.user_config.repository.required, true);
  assert.equal(manifest.server.mcp_config.args[0], "${__dirname}/" + manifest.server.entry_point);
  assert.equal(json(join(portable, "plugin.json")).name, manifest.name);
  assert.equal(json(join(claude, ".claude-plugin/plugin.json")).name, manifest.name);
  for (const skill of ["evidence-read", "evidence-record"]) {
    const path = join("skills", skill, "SKILL.md");
    const shared = readFileSync(join(portable, path), "utf8");
    assert.ok(shared.includes("name: " + skill));
    assert.equal(readFileSync(join(claude, path), "utf8"), shared);
  }
  const proofText = readFileSync(join(repo, "dist/ui/evidence.html"), "utf8");
  const isolatedEnv = { PATH: process.env.PATH, HOME: root, XDG_STATE_HOME: join(root, "state") };
  cpSync(join(repo, "test/fixtures/proof.md"), join(working, "map/composer.md"), { recursive: true });
  mkdirSync(join(working, "app"));
  writeFileSync(join(working, "app/composer.txt"), "Fixture source\n");
  const { feature, commit, instance } = proof.model;
  const doctor = join(working, "doctor.json");
  writeFileSync(doctor, JSON.stringify({
    instanceId: instance, appVersion: "1.0.0", buildCommit: commit, worktreeDirty: false,
    sourceFingerprint: "a".repeat(64), dataDirDigest: "b".repeat(64),
    doctor: { healthy: true, checks: [{ name: "fixture", status: "pass" }] },
  }));
  const run = (...args) => exec(process.execPath, [join(unpacked, manifest.server.entry_point), ...args], {
    cwd: working, env: isolatedEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  run("map", "sync", "map");
  run("run", "start", "--run", "package-smoke", "--doctor", doctor);
  run("verdict", "source-only", "--run", "package-smoke", "--feature", feature, "--reason", "Synthetic package smoke");
  run("seal", "--run", "package-smoke");
  assert.match(run("status", feature), /Couldn.t verify: Synthetic package smoke/);
  const substitute = (value, variables) => value.replace(/\$\{([^}]+)\}/g, (_, name) => {
    assert.ok(Object.hasOwn(variables, name), "unresolved " + name);
    return variables[name];
  });
  const packages = [
    [portable, json(join(portable, "mcp.json")).mcpServers[manifest.name], { PLUGIN_ROOT: portable }],
    [claude, json(join(claude, ".mcp.json")).mcpServers[manifest.name], { CLAUDE_PLUGIN_ROOT: claude, CLAUDE_PROJECT_DIR: working }],
    [unpacked, manifest.server.mcp_config, { __dirname: unpacked, "user_config.repository": working }],
  ];
  for (const [path, config, variables] of packages) {
    const cli = join(path, "server/dist/cli.js");
    assert.deepEqual(readFileSync(cli), readFileSync(join(repo, "dist/cli.js")));
    assert.deepEqual(readFileSync(join(path, "server/schema.sql")), readFileSync(join(repo, "schema.sql")));
    assert.equal(config.command, "node");
    const help = exec(config.command, [cli, "--help"], { cwd: working, env: isolatedEnv, encoding: "utf8" });
    assert.match(help, /blackbox serve \[--stdio\]/);

    const client = new Client({ name: "local-package-test", version: "1.0.0" }, {
      capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
    });
    try {
      await client.connect(new StdioClientTransport({
        command: config.command, args: config.args.map((value) => substitute(value, variables)), cwd: path,
        env: { ...isolatedEnv, ...config.env }, stderr: "ignore",
      }));
      const { tools } = await client.listTools();
      const show = tools.find(({ name }) => name === "evidence_show_proof");
      assert.equal(show.annotations.readOnlyHint, true);
      const uri = show._meta.ui.resourceUri;
      assert.equal(uri, "ui://agent-evidence/evidence.v1.html");
      const result = await client.readResource({ uri });
      assert.equal(result.contents[0].text, proofText);
      const sealed = await client.callTool({ name: show.name, arguments: { proof: feature, detail: true } });
      assert.equal(sealed.structuredContent?.kind, "Timeline");
      assert.equal(sealed.structuredContent.proof.verdict, "source-only");
      const map = await client.callTool({ name: "evidence_show_freshness", arguments: {} });
      assert.equal(map.structuredContent?.kind, "FreshnessMap");
      assert.equal(map.structuredContent.features.find((row) => row.feature === feature)?.state, "source");
    } finally {
      await client.close();
    }
  }
});
