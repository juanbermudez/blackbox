#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { exportBundle, importBundle } from "./bundle.js";
import { loadFeatureMap } from "./feature-map.js";
import { serveStdio } from "./mcp.js";
import { serveHttp } from "./mcp-http.js";
import { canonical, captureLevel, featureId, id, linkKind, nonempty, resultState, stamp, surface, verdictState } from "./model.js";
import type { Entry } from "./model.js";
import { diff, EvidenceReader, pack, renderDiff, renderQuery, renderText } from "./reader.js";
import { EvidenceStore } from "./store.js";
import { isSyncCommand, runSyncCommand, syncCommands } from "./sync-cli.js";
import { readSyncedProof, syncedCard } from "./sync-replica.js";
import { captureTerminal } from "./terminal-capture.js";
import { EvidenceWriter } from "./writer.js";

const common = { store: { type: "string" }, root: { type: "string" }, run: { type: "string" },
  remote: { type: "string" }, json: { type: "boolean" } } as const;
const pendingExec = "Pending evidence exec";
const commands = {
  ...syncCommands,
  "map sync": { args: "DIRECTORY", options: {} },
  "run start": { args: "", options: { doctor: "string", map: "string", skill: "string", capture: "string", agent: "string" } },
  "step begin": { args: "", options: { feature: "string", intent: "string", action: "string", expect: "string", surface: "string", recipe: "string", attempt: "string", step: "string" } },
  observe: { args: "", options: { step: "string", got: "string", result: "string" } },
  exec: { args: "-- COMMAND [ARGS…]", options: { step: "string", "record-args": "boolean", "transcript-timing": "boolean" } },
  link: { args: "KIND ID", options: { step: "string", url: "string" } },
  "moments import": { args: "FILE", options: {} },
  verdict: { args: "STATE", options: { feature: "string", prerequisite: "string", reason: "string" } },
  seal: { args: "", options: {} },
  status: { args: "FEATURE", options: {} },
  stale: { args: "", options: { since: "string" } },
  show: { args: "PROOF", options: { step: "string" } },
  query: { args: "PROOF", options: { where: "string", from: "string", to: "string", after: "string", limit: "string" } },
  diff: { args: "BEFORE AFTER", options: {} },
  pack: { args: "PROOF", options: { "max-tokens": "string", images: "boolean" } },
  export: { args: "RUN FILE.aeb", options: {} },
  import: { args: "FILE.aeb", options: {} },
  serve: { args: "", options: { stdio: "boolean", http: "boolean", port: "string" } },
} as const;

function usage() {
  return [
    "Usage: blackbox <command> [--root PATH] [--store PATH] [--run ID] [--remote NAME] [--json]",
    ...Object.entries(commands).map(([command, spec]) =>
      `  blackbox ${command}${spec.args ? ` ${spec.args}` : ""}${Object.entries(spec.options).map(([flag, type]) => ` [--${flag}${type === "string" ? " VALUE" : ""}]`).join("")}`),
    "This release also installs evidence as an alias.",
  ].join("\n");
}

function number(value: string | boolean | undefined) {
  return value === undefined ? undefined : z.number().finite().parse(Number(nonempty.parse(value)));
}

function stepNumber(value: string | boolean | undefined) {
  return z.number().int().positive().optional().parse(number(value));
}

const moment = z.object({
  name: nonempty, durationMs: z.number().nonnegative(), budgetMs: z.number().nonnegative().optional(),
  outcome: z.enum(["ok", "abandoned", "error"]), machine: z.json(), tags: z.record(z.string(), z.string()).default({}),
});

async function main(argv: string[]) {
  const [first, second] = argv;
  if (!first || first === "--help" || first === "help" || argv.slice(0, argv.indexOf("--") < 0 ? undefined : argv.indexOf("--")).includes("--help")) {
    process.stdout.write(usage() + "\n");
    return;
  }
  const grouped = ["map", "run", "step", "moments", "remote", "hub", "note"].includes(first);
  const name = grouped ? `${first} ${second ?? ""}` : first;
  if (!isCommand(name)) throw new Error(`Unknown command ${name}. Run blackbox --help.`);
  const spec = commands[name];
  const args = argv.slice(grouped ? 2 : 1);
  const separator = args.indexOf("--");
  if (name === "exec" && separator === -1) throw new Error("Use blackbox exec -- COMMAND [ARGS…]");
  const { values: parsedValues, positionals } = parseArgs({
    args: name === "exec" ? args.slice(0, separator) : args,
    options: { ...common, ...Object.fromEntries(Object.entries(spec.options).map(([flag, type]) => [flag, { type }])) },
    allowPositionals: true,
  });
  const values: Record<string, string | boolean | undefined> = parsedValues;
  const expected = name === "exec" || !spec.args ? 0 : spec.args.split(" ").length;
  if (name === "publish" ? positionals.length > 1 : positionals.length !== expected) {
    throw new Error(`Usage: blackbox ${name} ${spec.args}`.trim());
  }
  const [firstArg, secondArg] = positionals;
  const value = (key: string) => typeof values[key] === "string" ? values[key] : undefined;
  const root = resolve(value("root") ?? process.env.EVIDENCE_ROOT ?? process.cwd());
  const directory = resolve(root, value("store") ?? process.env.EVIDENCE_DIR ?? ".evidence");
  const selected = value("run") ?? process.env.EVIDENCE_RUN;
  const options = { root, directory };
  const emit = (text: string, structured?: unknown) => {
    process.stdout.write((values.json && structured !== undefined ? canonical(structured) : text) + "\n");
  };
  if (isSyncCommand(name)) {
    await runSyncCommand(name, { ...options, positionals, values, emit });
    return;
  }
  if (name === "serve") {
    if (values.http && values.stdio) throw new Error("Select either --stdio or --http");
    if (values.http) {
      const port = z.number().int().min(0).max(65_535).parse(number(value("port")) ?? 0);
      const { url } = await serveHttp(options, port);
      emit(url, { url });
    } else {
      if (value("port") !== undefined) throw new Error("--port requires --http");
      await serveStdio(options);
    }
    return;
  }
  if (name === "map sync") {
    const features = loadFeatureMap(root, firstArg);
    const map = relative(root, resolve(root, firstArg));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const local = join(directory, "feature-map.json");
    const temp = `${local}.${randomUUID()}`;
    writeFileSync(temp, canonical({ map }) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, local);
    emit(`Synced ${features.length} recipes from ${map}`, { map, recipes: features.length });
    return;
  }
  if ((name === "status" || name === "show") && value("remote")) {
    const entry = readSyncedProof(directory, firstArg, value("remote"));
    if (!entry) emit(`No synced proof for ${firstArg}`);
    else if (name === "status") {
      const card = syncedCard(entry);
      emit(renderText(card), card);
    } else {
      const selectedStep = stepNumber(value("step"));
      const steps = entry.proof.labels.filter(({ step }) => selectedStep === undefined || step === selectedStep);
      const lines = [renderText(syncedCard(entry)), ...steps.map(({ step, label, result }) => `${step}. ${label} — ${result ?? "pending"}`),
        ...entry.attachments.map(({ kind, digest }) => `${kind}: ${digest}`)];
      emit(lines.join("\n"), entry);
    }
    return;
  }
  if (name === "status" || name === "stale" || name === "show" || name === "query" || name === "diff" || name === "pack" || name === "export") {
    const reader = new EvidenceReader(options);
    try {
      switch (name) {
        case "status": {
          const local = reader.status(firstArg);
          const synced = local ? null : readSyncedProof(directory, firstArg);
          const view = local ?? (synced ? syncedCard(synced) : null);
          emit(view ? renderText(view) : `No sealed proof for ${firstArg}`, view);
          break;
        }
        case "stale": {
          const view = reader.stale(value("since"));
          emit(renderText(view), view);
          break;
        }
        case "show": {
          const view = reader.show(firstArg, stepNumber(value("step")));
          emit(renderText(view), view);
          break;
        }
        case "query": {
          const view = reader.query(firstArg, { where: value("where"), from: number(value("from")), to: number(value("to")),
            after: number(value("after")), limit: number(value("limit")) });
          emit(renderQuery(view), view);
          break;
        }
        case "diff": {
          const comparison = diff(reader, firstArg, secondArg);
          emit(renderDiff(comparison), comparison);
          break;
        }
        case "pack": {
          const view = pack(reader, firstArg, number(value("max-tokens")), values.images === true);
          emit(view.text, view);
          break;
        }
        case "export": {
          const bundle = exportBundle(reader, firstArg, secondArg);
          emit(bundle, { bundle, path: secondArg });
          break;
        }
      }
    } finally { reader.close(); }
    return;
  }
  const store = new EvidenceStore(options);
  try {
    if (name === "import") {
      const bundle = importBundle(store, firstArg);
      emit(bundle, { bundle });
      return;
    }
    if (name === "run start") {
      const doctor = stamp.parse(JSON.parse(readFileSync(nonempty.parse(value("doctor")), "utf8")));
      const map = value("map") ?? z.object({ map: nonempty }).parse(JSON.parse(readFileSync(join(directory, "feature-map.json"), "utf8"))).map;
      const run = store.start({
        runId: id.parse(selected ?? randomUUID()), stamp: doctor, features: loadFeatureMap(root, map),
        skill: value("skill") ?? "verification", agent: value("agent"), captureLevel: captureLevel.optional().parse(value("capture")),
      });
      emit(run, { run });
      return;
    }
    const run = store.run(selected);
    const runId = id.parse(run.run_id);
    const step = stepNumber(value("step"));
    const activeStep = () => {
      if (step !== undefined) return step;
      const active = store.all("SELECT step_no FROM step WHERE run_key=? AND result IS NULL LIMIT 2", run.run_key);
      if (active.length !== 1) throw new Error("Select a step with --step");
      return Number(active[0].step_no);
    };
    const write = (entries: Entry[], text: string) => { store.append(runId, entries); emit(text, { run: runId, entries: entries.length }); };
    switch (name) {
      case "step begin": {
        const begin = () => {
          const last = store.one("SELECT max(step_no) AS number FROM step WHERE run_key=?", run.run_key);
          return step ?? Number(last?.number ?? 0) + 1;
        };
        const stepNo = begin();
        write([{
          kind: "begin", stepNo, featureId: featureId.parse(value("feature")), recipeStepId: id.parse(value("recipe") ?? `step-${stepNo}`),
          intent: nonempty.parse(value("intent")), action: nonempty.parse(value("action") ?? pendingExec),
          expected: nonempty.parse(value("expect")), surface: surface.parse(value("surface")), attempt: stepNumber(value("attempt")),
        }], `Started step ${stepNo}`);
        break;
      }
      case "observe": {
        const stepNo = activeStep();
        write([{ kind: "observe", stepNo, observed: nonempty.parse(value("got")), result: resultState.parse(value("result")) }], `Recorded step ${stepNo}`);
        break;
      }
      case "exec": {
        const [command, ...tail] = args.slice(separator + 1);
        if (!command) throw new Error("Missing command after --");
        const stepNo = activeStep();
        if (values["record-args"]) {
          store.setAction(runId, stepNo, canonical([command, ...tail]));
        } else if (store.one("SELECT action_json FROM step WHERE run_key=? AND step_no=?", run.run_key, stepNo)
          ?.action_json === canonical(pendingExec)) {
          store.setAction(runId, stepNo, `Run ${basename(command)}`);
        }
        const writer = new EvidenceWriter({ ...options, runId });
        try {
          const result = await captureTerminal({
            sink: writer, stepNo, command, args: tail,
            transcript: values["transcript-timing"] ? "timing" : undefined,
          });
          process.exitCode = result.code ?? 1;
        } finally {
          await writer.close();
        }
        break;
      }
      case "link":
        write([{ kind: "link", stepNo: step, type: linkKind.parse(firstArg), externalId: secondArg, url: value("url") }], "Recorded evidence link");
        break;
      case "moments import": {
        const entries = readFileSync(firstArg, "utf8").split("\n").filter((line) => line.trim())
          .map((line): Entry => ({ kind: "moment", ...moment.parse(JSON.parse(line)) }));
        write(entries, `Imported ${entries.length} moments`);
        break;
      }
      case "verdict": {
        const state = verdictState.parse(firstArg);
        write([{ kind: "verdict", featureId: featureId.parse(value("feature")), state,
          prerequisite: value("prerequisite"), reason: value("reason") }], state);
        break;
      }
      case "seal": {
        const bundle = store.seal(runId);
        emit(bundle, { run: runId, bundle });
        break;
      }
    }
  } finally { store.close(); }
}

function isCommand(name: string): name is keyof typeof commands {
  return Object.hasOwn(commands, name);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`evidence: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
