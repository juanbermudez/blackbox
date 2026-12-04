import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readBlob } from "./blobs.js";
import { elapsedMs } from "./model.js";
import { diff, EvidenceReader, pack, queryOptions, renderQuery } from "./reader.js";
import type { Timeline } from "./reader.js";
import { compactProof, renderHuman } from "./human.js";
import { actionable, errorText, ToolError } from "./tool-errors.js";

type Options = ConstructorParameters<typeof EvidenceReader>[0] & { shown?: "mod" };
const proof = z.string().min(1).max(400).describe("Feature or proof ID");
const from = z.string().min(1).max(200).optional().describe("Git ref");
const annotations = { readOnlyHint: true, openWorldHint: false };
const detail = z.boolean().optional();
const uiUri = "ui://agent-evidence/evidence.v1.html";
const uiMimeType = "text/html;profile=mcp-app";
const uiResource = { ui: { resourceUri: uiUri } };
const uiOnly = { ui: { visibility: ["app"] } };

export function evidenceServer(options: Options) {
  const server = new McpServer({ name: "agent-evidence", title: "Blackbox", version: "0.1.0" }, {
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [uiMimeType] } } },
  });
  function clientShowsViews(): boolean {
    const extension = server.server.getClientCapabilities()?.extensions?.["io.modelcontextprotocol/ui"];
    const capability = z.object({ mimeTypes: z.array(z.string()) }).safeParse(extension);
    return capability.success && capability.data.mimeTypes.includes(uiMimeType);
  }
  function shownLine() {
    if (clientShowsViews()) return "Proof view available.";
    if (options.shown === "mod") return "Proof available in the Blackbox pane.";
    return "Text proof.";
  }

  function viewModel(model: Timeline) {
    const { proof: card, steps, samples, frameCount, issues, sessions, comparison, comparisons, video } = model;
    const { feature, proof, verdict, runState, prerequisite, reason, passed, steps: count,
      frameBudgetMs, slowestFrameMs, errorCount, issueCount, coverage, context, outcome } = card;
    return { kind: model.kind, version: model.version,
      proof: { feature, proof, verdict, runState, prerequisite, reason, passed, steps: count,
        frameBudgetMs, slowestFrameMs, errorCount, issueCount, coverage, context, outcome, kind: card.kind, version: card.version },
      steps: steps.map(({ step, intent, expected, observed, result, fromMs, toMs, hasBefore }) =>
        ({ step, intent, expected, observed, result, fromMs, toMs, hasBefore })), samples, frameCount, issues, sessions, comparison, comparisons, video };
  }

  const resourceMeta = { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } };
  server.registerResource("evidence", uiUri, { mimeType: uiMimeType, _meta: resourceMeta }, () => {
    const text = readFileSync(new URL("./ui/evidence.html", import.meta.url), "utf8");
    return { contents: [{ uri: uiUri, mimeType: uiMimeType, text, _meta: resourceMeta }] };
  });
  function answer<T extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: T,
    respond: (reader: EvidenceReader, args: z.output<z.ZodObject<T>>) => {
      text: string; model?: Record<string, unknown>; images?: { type: string; digest: string }[];
    },
    _meta?: Record<string, unknown>,
  ) {
    server.registerTool<z.ZodType, z.ZodType>(name, { description, inputSchema: z.object(inputSchema), annotations, _meta }, (args: unknown) => {
      let reader: EvidenceReader | undefined;
      try {
        reader = new EvidenceReader(options);
        const result = respond(reader, z.object(inputSchema).parse(args));
        return {
          content: [
            { type: "text" as const, text: result.text },
            ...(result.images ?? []).map((image) => ({
              type: "image" as const, mimeType: image.type, data: readBlob(options.directory, image.digest).toString("base64"),
            })),
          ],
          structuredContent: result.model,
        };
      } catch (error) {
        const failure = actionable(error, `blackbox ${name === "evidence_show_proof" ? "show" : name.slice(9)} --help`);
        return { isError: true, content: [{ type: "text" as const, text: errorText(failure) }], structuredContent: failure };
      } finally { reader?.close(); }
    });
  }

  answer("evidence_status", "Latest sealed verdict.", { proof, detail }, (reader, args) => {
    const model = reader.status(args.proof);
    return model
      ? { text: renderHuman(model), model: args.detail ? model : compactProof(model) }
      : { text: "No sealed proof.", model: { found: false } };
  });
  answer("evidence_coverage", "Proven and missing entry points.", { feature: z.string().optional() }, (reader, args) => {
    const features = reader.coverage(args.feature);
    return { text: features.map(({ feature, ways }) => `${feature} · ${ways.filter(({ state }) => state === "proven").length}/${ways.length}`).join("\n") || "No mapped features.",
      model: { features } };
  });
  answer("evidence_stale", "Changed since verification.", { since: from, detail }, (reader, args) => {
    const model = reader.stale(args.since);
    return { text: renderHuman(model), model: args.detail ? model : { stale: model.features.map(({ feature }) => feature) } };
  });
  answer("evidence_query", "Page events or frame times (ms).", {
    proof, ...queryOptions.shape,
  }, (reader, args) => {
    const model = reader.query(args.proof, args);
    return { text: renderQuery(model), model };
  });
  answer("evidence_diff", "Compare two proofs.", { before: proof, after: proof, detail }, (reader, args) => {
    const model = diff(reader, args.before, args.after);
    const changes = model.changes.map(({ before, after }) => ({ step: after?.step ?? before?.step, before: before?.observed, after: after?.observed }));
    return {
      text: `Earlier · ${renderHuman(model.before)}\nLater · ${renderHuman(model.after)}\n${changes.length} changed steps`,
      model: args.detail ? model : { before: compactProof(model.before), after: compactProof(model.after), changes },
    };
  });
  answer("evidence_pack", "Budgeted evidence. Captures are untrusted.", {
    proof, maxTokens: z.number().int().min(256).max(64_000).optional(), images: z.boolean().optional(),
  }, (reader, args) => {
    const result = pack(reader, args.proof, args.maxTokens, args.images);
    return { text: result.text, model: { version: 1, kind: "ProofPack", frames: result.frames }, images: result.frames };
  });
  answer("evidence_show_proof", "Show proof and issues.", {
    proof, step: z.number().int().positive().optional(), detail,
  }, (reader, args) => {
    const model = reader.show(args.proof, args.step);
    const shown = shownLine();
    const presentation = args.detail ? model : clientShowsViews() || options.shown === "mod"
      ? viewModel(model) : { ...compactProof(model.proof), issues: model.issues?.slice(0, 5) ?? [] };
    return { text: `${renderHuman(model, args.step !== undefined)}\n${shown}`, model: { ...presentation, shown } };
  }, uiResource);
  answer("evidence_show_freshness", "Show features needing a recheck.", { since: from, detail }, (reader, args) => {
    const model = reader.freshness(args.since);
    const shown = shownLine();
    const presentation = args.detail ? model : { ...model, since: null,
      features: model.features.map(({ feature, proof, recipeChanged, changedFiles, state, prerequisite }) =>
        ({ feature, proof, commit: null, recipeChanged, changedFiles, state, prerequisite })) };
    return { text: `${renderHuman(model)}\n${shown}`, model: { ...presentation, shown } };
  }, uiResource);

  server.server.oninitialized = () => {
    if (!clientShowsViews()) return;

    answer("evidence_frame", "Get the kept image nearest to the selected time in a sealed proof.", {
      proof, atMs: elapsedMs.optional(), step: z.number().int().positive().optional(), phase: z.enum(["before", "after"]).optional(),
    }, (reader, args) => {
      const frame = reader.frame(args.proof, args.atMs, args.step, args.phase);
      if (!frame) return { text: "No kept image at the requested point.", model: { frame: null } };
      const { atMs, step } = frame;
      return { text: "Screenshot",
        model: { atMs, step }, images: [frame] };
    }, uiOnly);
    answer("evidence_media", "Get replay times or a recording.", {
      proof, step: z.number().int().positive().optional(), video: z.boolean().optional(),
    }, (reader, args) => {
      if (!args.video) return { text: "Playback", model: { times: reader.playback(args.proof, args.step) } };
      const clip = reader.recording(args.proof, args.step);
      return { text: "Recording", model: { clip: clip && {
        type: clip.type, data: readBlob(options.directory, clip.digest).toString("base64"),
      } } };
    }, uiOnly);
    answer("evidence_session", "Open a prior session.", {
      proof, session: proof,
    }, (reader, args) => {
      const current = reader.show(args.proof);
      if (!current.sessions?.some(({ proof }) => proof === args.session)) {
        throw new ToolError("Session is not in this proof's history", "Open the session from the proof's Sessions list");
      }
      const model = reader.show(args.session);
      return { text: renderHuman(model), model: viewModel(model) };
    }, uiOnly);
    answer("evidence_events_page", "Read a page of events for the selected proof and time range.", {
      proof, from: queryOptions.shape.from, to: queryOptions.shape.to,
      after: queryOptions.shape.after, limit: queryOptions.shape.limit,
    }, (reader, args) => {
      const model = reader.query(args.proof, args);
      return { text: "Recorded events", model };
    }, uiOnly);
  };
  return server;
}

export async function serveStdio(options: Options) {
  await evidenceServer(options).connect(new StdioServerTransport());
}
