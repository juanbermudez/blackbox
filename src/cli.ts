#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { readBlob } from "./blobs.js";
import { renderProofComment, renderProofHtml } from "./report.js";
import { exportBundle, importBundle, verifyBundle } from "./bundle.js";
import { loadFeatureMap } from "./feature-map.js";
import { serveStdio } from "./mcp.js";
import { serveHttp } from "./mcp-http.js";
import { canonical, captureLevel, featureId, id, limits, linkKind, nonempty, resultState, stamp, surface, testContext, verdictState } from "./model.js";
import type { Entry } from "./model.js";
import { diff, EvidenceReader, pack, renderQuery } from "./reader.js";
import { compactProof, coverageLine, featureTitle, renderHuman } from "./human.js";
import { actionable, errorText, shellArg, ToolError } from "./tool-errors.js";
import { EvidenceStore } from "./store.js";
import { hostCommands, isHostCommand, runHostCommand } from "./host-cli.js";
import { isSyncCommand, runSyncCommand, syncCommands } from "./sync-cli.js";
import { readSyncedProof, syncedCard } from "./sync-replica.js";
import { captureTerminal } from "./terminal-capture.js";
import { EvidenceWriter } from "./writer.js";

const common = { store: { type: "string" }, root: { type: "string" }, run: { type: "string" },
  remote: { type: "string" }, json: { type: "boolean" }, compact: { type: "boolean" } } as const;
const pendingExec = "Pending evidence exec";
const commands = {
  ...syncCommands,
  ...hostCommands,
  "map sync": { args: "DIRECTORY", options: {} },
  "run start": { args: "", options: { doctor: "string", map: "string", skill: "string", capture: "string", agent: "string", environment: "string", data: "string", mocked: "string" } },
  "step begin": { args: "", options: { feature: "string", intent: "string", action: "string", expect: "string", surface: "string", recipe: "string", attempt: "string", step: "string", way: "string", check: "string" } },
  observe: { args: "", options: { step: "string", got: "string", result: "string" } },
  exec: { args: "-- COMMAND [ARGS…]", options: { step: "string", "record-args": "boolean", "transcript-timing": "boolean" } },
  link: { args: "KIND ID", options: { step: "string", url: "string" } },
  "moments import": { args: "FILE", options: {} },
  verdict: { args: "STATE", options: { feature: "string", prerequisite: "string", reason: "string", way: "string" } },
  "attach-video": { args: "FILE", options: { step: "string" } },
  "accept-check": { args: "", options: { step: "string", by: "string" } },
  coverage: { args: "[FEATURE]", options: {} },
  report: { args: "PROOF", options: { format: "string", "proof-url": "string" } },
  seal: { args: "", options: {} },
  status: { args: "FEATURE", options: {} },
  stale: { args: "", options: { since: "string" } },
  show: { args: "PROOF", options: { step: "string", detail: "boolean" } },
  verify: { args: "RUN", options: {} },
  query: { args: "PROOF", options: { where: "string", from: "string", to: "string", after: "string", limit: "string" } },
  diff: { args: "BEFORE AFTER", options: {} },
  pack: { args: "PROOF", options: { "max-tokens": "string", images: "boolean" } },
  export: { args: "RUN FILE.aeb", options: {} },
  import: { args: "FILE.aeb", options: {} },
  serve: { args: "", options: { stdio: "boolean", http: "boolean", port: "string", shown: "string" } },
} as const;

function usage(name?: string) {
  const entries = Object.entries(commands).filter(([key]) => !name || name === key);
  return [
    "Usage: blackbox <command> [--root PATH] [--store PATH] [--run ID] [--remote NAME] [--json|--compact]",
    ...entries.map(([command, spec]) =>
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

let fix = "blackbox --help";

async function main(argv: string[]) {
  const [first, second] = argv;
  const grouped = ["map", "run", "step", "moments", "remote", "hub", "note"].includes(first);
  const name = grouped ? `${first} ${second ?? ""}` : first;
  if (!name || first === "help" || argv.slice(0, argv.indexOf("--") < 0 ? undefined : argv.indexOf("--")).includes("--help")) {
    process.stdout.write(usage(isCommand(name) ? name : undefined) + "\n");
    return;
  }
  if (!isCommand(name)) throw new Error(`Unknown command ${name}`);
  fix = `blackbox ${name} --help`;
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
  if (!values.json && !values.compact && process.env.BLACKBOX_OUTPUT === "compact") values.compact = true;
  const expected = name === "exec" || !spec.args ? 0 : spec.args.split(" ").length;
  if (name === "publish" || name === "coverage" ? positionals.length > 1 : positionals.length !== expected) {
    throw new Error(`Usage: blackbox ${name} ${spec.args}`.trim());
  }
  const [firstArg, secondArg] = positionals;
  const value = (key: string) => typeof values[key] === "string" ? values[key] : undefined;
  const root = resolve(value("root") ?? process.env.EVIDENCE_ROOT ?? process.cwd());
  const directory = resolve(root, value("store") ?? process.env.EVIDENCE_DIR ?? ".evidence");
  const selected = value("run") ?? process.env.EVIDENCE_RUN;
  const options = { root, directory };
  const emit = (text: string, structured?: unknown) => {
    process.stdout.write(((values.json || values.compact) && structured !== undefined ? canonical(structured) : text) + "\n");
  };
  if (isSyncCommand(name)) {
    await runSyncCommand(name, { ...options, positionals, values, emit });
    return;
  }
  if (isHostCommand(name)) {
    runHostCommand(name, { positionals, values, emit });
    return;
  }
  if (name === "serve") {
    if (values.http && values.stdio) throw new Error("Select either --stdio or --http");
    const shown = z.enum(["mod"]).optional().parse(value("shown"));
    if (values.http) {
      const port = z.number().int().min(0).max(65_535).parse(number(value("port")) ?? 0);
      const { url } = await serveHttp({ ...options, shown }, port);
      emit(url, { url });
    } else {
      if (value("port") !== undefined) throw new Error("--port requires --http");
      await serveStdio({ ...options, shown });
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
    new EvidenceStore(options).close();
    emit(`Synced ${features.length} recipes from ${map}`, { map, recipes: features.length });
    return;
  }
  if (name === "coverage" || name === "report") {
    const reader = new EvidenceReader(options);
    try {
      if (name === "coverage") {
        const rows = reader.coverage(firstArg);
        const text = rows.map((row) => [`${featureTitle(row.feature)} · ${coverageLine(row)}`,
          ...row.ways.filter(({ state }) => state !== "proven").map(({ label, state }) => `  ${label} · ${state}`)].join("\n")).join("\n");
        emit(text || "No mapped features.", rows);
      } else {
        const format = z.enum(["html", "md"]).parse(value("format") ?? "html");
        const view = reader.show(firstArg);
        if (format === "md") emit(renderProofComment(view, value("proof-url")));
        else {
          const issue = view.issues?.find(({ atMs }) => atMs !== null);
          const image = reader.frame(view.proof.proof, issue?.atMs ?? undefined, issue?.step ?? undefined);
          emit(renderProofHtml(view, image ? { mimeType: image.type, data: readBlob(directory, image.digest) } : undefined));
        }
      }
    } finally { reader.close(); }
    return;
  }
  if (name === "verify") {
    const reader = new EvidenceReader(options);
    try {
      const run = reader.run(firstArg);
      if (run.manifest_digest === null) throw new ToolError("This run is still open", `blackbox seal --run ${shellArg(firstArg)}`);
      const bundle = verifyBundle(reader, firstArg);
      emit("Proof integrity checked", values.compact ? { ok: true } : { ok: true, bundle });
    } finally { reader.close(); }
    return;
  }
  if ((name === "status" || name === "show") && value("remote")) {
    const entry = readSyncedProof(directory, firstArg, value("remote"));
    if (!entry) emit(`No synced proof for ${firstArg}`);
    else if (name === "status") {
      const card = syncedCard(entry);
      emit(renderHuman(card), values.compact ? compactProof(card) : card);
    } else {
      const selectedStep = stepNumber(value("step"));
      const steps = entry.proof.labels.filter(({ step }) => selectedStep === undefined || step === selectedStep);
      const lines = [renderHuman(syncedCard(entry)), ...steps.map(({ step, label, result }) => `${step}. ${label} — ${result ?? "pending"}`)];
      emit(lines.join("\n"), values.compact ? compactProof(syncedCard(entry)) : entry);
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
          emit(view ? renderHuman(view) : `No sealed proof for ${featureTitle(firstArg)}`, view && values.compact ? compactProof(view) : view);
          break;
        }
        case "stale": {
          const view = reader.stale(value("since"));
          emit(renderHuman(view), view);
          break;
        }
        case "show": {
          const view = reader.show(firstArg, stepNumber(value("step")));
          emit(renderHuman(view, Boolean(values.detail || value("step"))), values.compact ? compactProof(view.proof) : view);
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
          emit([renderHuman(comparison.before), renderHuman(comparison.after),
            ...comparison.changes.map(({ before, after }) => `${after?.intent ?? before?.intent} · ${before?.observed ?? "—"} → ${after?.observed ?? "—"}`)].join("\n"), comparison);
          break;
        }
        case "pack": {
          const view = pack(reader, firstArg, number(value("max-tokens")), values.images === true);
          emit(view.text, view);
          break;
        }
        case "export": {
          const bundle = exportBundle(reader, firstArg, secondArg);
          emit("Exported proof", { bundle, path: secondArg });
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
      emit("Imported proof", { bundle });
      return;
    }
    if (name === "run start") {
      const doctorFile = value("doctor");
      if (!doctorFile) throw new ToolError("Missing --doctor", "blackbox run start --doctor STAMP.json");
      const doctor = stamp.parse(JSON.parse(readFileSync(doctorFile, "utf8")));
      const map = value("map") ?? z.object({ map: nonempty }).parse(JSON.parse(readFileSync(join(directory, "feature-map.json"), "utf8"))).map;
      const context = value("environment") || value("data") || value("mocked")
        ? testContext.parse({ environment: value("environment"), data: value("data"), mocked: value("mocked")?.split(",").map((part) => part.trim()) })
        : undefined;
      const run = store.start({ context,
        runId: id.parse(selected ?? randomUUID()), stamp: doctor, features: loadFeatureMap(root, map),
        skill: value("skill") ?? "verification", agent: value("agent"), captureLevel: captureLevel.optional().parse(value("capture")),
      });
      emit("Recording started", { run });
      return;
    }
    const run = store.run(selected);
    const runId = id.parse(run.run_id);
    const step = stepNumber(value("step"));
    const activeStep = () => {
      if (step !== undefined) return step;
      const active = store.all("SELECT step_no FROM step WHERE run_key=? AND result IS NULL ORDER BY step_no LIMIT 2", run.run_key);
      if (active.length !== 1) {
        if (active.length > 1) throw new ToolError("Multiple steps are open",
          `blackbox ${name} --run ${shellArg(runId)} --step ${active[0].step_no} ${name === "observe" ? "--got OBSERVATION --result pass" : "-- COMMAND"}`);
        throw new ToolError("No step is open", "blackbox step begin --feature FEATURE --surface SURFACE --intent INTENT --expect EXPECTED");
      }
      return Number(active[0].step_no);
    };
    const write = (entries: Entry[], text: string, brief: unknown = { ok: true }) => {
      store.append(runId, entries);
      emit(text, values.compact ? brief : { run: runId, entries: entries.length });
    };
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
          way: id.optional().parse(value("way")), check: id.optional().parse(value("check")),
        }], `Started step ${stepNo}`, { step: stepNo });
        break;
      }
      case "attach-video": {
        const mediaType = firstArg.endsWith(".webm") ? "video/webm" : firstArg.endsWith(".mp4") ? "video/mp4" : null;
        if (!mediaType || statSync(firstArg).size > limits.videoBytes)
          throw new ToolError("Use a WebM or MP4 recording under 6 MB", `ffmpeg -i ${shellArg(firstArg)} -an -fs 5900000 proof.webm`);
        write([{ kind: "video", stepNo: step, mediaType, data: readFileSync(firstArg) }], "Recording attached");
        break;
      }
      case "accept-check":
        write([{ kind: "accept-check", stepNo: z.number().int().positive().parse(step), by: nonempty.parse(value("by")) }], "Expectation change accepted");
        break;
      case "observe": {
        const stepNo = activeStep();
        write([{ kind: "observe", stepNo, observed: nonempty.parse(value("got")), result: resultState.parse(value("result")) }], `Recorded step ${stepNo}`, { step: stepNo });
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
          prerequisite: value("prerequisite"), reason: value("reason"), way: id.optional().parse(value("way")) }], "Verdict recorded", { verdict: state });
        break;
      }
      case "seal": {
        const bundle = store.seal(runId);
        emit("Proof sealed", values.compact ? { bundle } : { run: runId, bundle });
        break;
      }
    }
  } finally { store.close(); }
}

function isCommand(name: string): name is keyof typeof commands {
  return Object.hasOwn(commands, name);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const failure = actionable(error, fix);
  const flags = process.argv.slice(2);
  const boundary = flags.indexOf("--");
  const json = process.env.BLACKBOX_OUTPUT === "compact" || (boundary < 0 ? flags : flags.slice(0, boundary)).some((flag) => flag === "--json" || flag === "--compact");
  process.stderr.write((json ? canonical(failure) : `blackbox: ${errorText(failure)}`) + "\n");
  process.exitCode = 1;
});
