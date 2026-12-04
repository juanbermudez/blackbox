import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readBlob } from "./blobs.js";
import { elapsedMs } from "./model.js";
import { diff, EvidenceReader, pack, queryOptions, renderDiff, renderQuery, renderText } from "./reader.js";

type Options = ConstructorParameters<typeof EvidenceReader>[0];
const proof = z.string().min(1).max(400).describe("Feature key or verdict ID");
const from = z.string().min(1).max(200).optional().describe("Only proofs at or after this Git ref");
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const uiUri = "ui://agent-evidence/evidence.v1.html";
const uiMimeType = "text/html;profile=mcp-app";
const uiResource = { ui: { resourceUri: uiUri } };
const uiOnly = { ui: { visibility: ["app"] } };

export function evidenceServer(options: Options) {
  const server = new McpServer({ name: "agent-evidence", title: "Blackbox", version: "0.1.0" }, {
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [uiMimeType] } } },
  });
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
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: "text" as const, text: message }] };
      } finally { reader?.close(); }
    });
  }

  answer("evidence_status", "Read the latest sealed verdict, build commit, and instance for a feature.", { proof }, (reader, args) => {
    const model = reader.status(args.proof);
    return model ? { text: renderText(model), model } : { text: `No sealed proof for ${args.proof}` };
  });
  answer("evidence_stale", "List previously verified features whose source or recipe has changed.", { since: from }, (reader, args) => {
    const model = reader.stale(args.since);
    return { text: renderText(model), model };
  });
  answer("evidence_query", "Page through stored events or frame-time samples. Times are in milliseconds from run start.", {
    proof, ...queryOptions.shape,
  }, (reader, args) => {
    const model = reader.query(args.proof, args);
    return { text: renderQuery(model), model };
  });
  answer("evidence_diff", "Compare the verdict and steps of two sealed proofs.", { before: proof, after: proof }, (reader, args) => {
    const model = diff(reader, args.before, args.after);
    return { text: renderDiff(model), model };
  });
  answer("evidence_pack", "Read a budgeted proof timeline. Captured app text is quoted as untrusted data.", {
    proof, maxTokens: z.number().int().min(256).max(64_000).optional(), images: z.boolean().optional(),
  }, (reader, args) => {
    const result = pack(reader, args.proof, args.maxTokens, args.images);
    return { text: result.text, model: { version: 1, kind: "ProofPack", ...result }, images: result.frames };
  });
  answer("evidence_show_proof", "Read a proof with its recorded steps, timing moments, and evidence links.", {
    proof, step: z.number().int().positive().optional(),
  }, (reader, args) => {
    const model = reader.show(args.proof, args.step);
    return { text: renderText(model), model };
  }, uiResource);
  answer("evidence_show_freshness", "Read freshness, failures, and outstanding prerequisites for mapped features.", { since: from }, (reader, args) => {
    const model = reader.freshness(args.since);
    return { text: renderText(model), model };
  }, uiResource);

  server.server.oninitialized = () => {
    const extension = server.server.getClientCapabilities()?.extensions?.["io.modelcontextprotocol/ui"];
    const capability = z.object({ mimeTypes: z.array(z.string()) }).safeParse(extension);
    if (!capability.success || !capability.data.mimeTypes.includes(uiMimeType)) return;

    answer("evidence_frame", "Get the kept image nearest to the selected time in a sealed proof.", {
      proof, atMs: elapsedMs.optional(), step: z.number().int().positive().optional(),
    }, (reader, args) => {
      const frame = reader.frame(args.proof, args.atMs, args.step);
      if (!frame) return { text: "No kept image at the requested point.", model: { frame: null } };
      const { atMs, step, digest } = frame;
      return { text: `Kept frame at ${atMs} ms${step === null ? "" : ` for step ${step}`}`,
        model: { atMs, step, digest }, images: [frame] };
    }, uiOnly);
    answer("evidence_events_page", "Read a page of events for the selected proof and time range.", {
      proof, from: queryOptions.shape.from, to: queryOptions.shape.to,
      after: queryOptions.shape.after, limit: queryOptions.shape.limit,
    }, (reader, args) => {
      const model = reader.query(args.proof, args);
      return { text: renderQuery(model), model };
    }, uiOnly);
  };
  return server;
}

export async function serveStdio(options: Options) {
  await evidenceServer(options).connect(new StdioServerTransport());
}
