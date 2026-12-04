import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { canonical, captureLevel, id } from "./model.js";
import { HubClient, readProjectToken } from "./sync-client.js";
import { serveHub } from "./sync-http.js";
import { noteSchema } from "./sync-protocol.js";
import { SyncReplica } from "./sync-replica.js";
import { preparePublication, redactSharedText } from "./sync-scrub.js";
import { SqliteHubStore } from "./sync-sqlite.js";

const tokenFile = { "token-file": "string" } as const;
export const syncCommands = {
  "remote add": { args: "NAME URL", options: {} },
  "hub serve": { args: "", options: { host: "string", port: "string", "tokens-file": "string" } },
  publish: { args: "[RUN]", options: { ...tokenFile, all: "boolean", level: "string", "allow-raw-frames": "boolean", "dry-run": "boolean" } },
  pull: { args: "", options: { ...tokenFile, watch: "boolean" } },
  fetch: { args: "HASH FILE", options: tokenFile },
  "note add": { args: "FILE", options: tokenFile },
} as const;

type SyncCommand = keyof typeof syncCommands;
export function isSyncCommand(command: string): command is SyncCommand {
  return Object.hasOwn(syncCommands, command);
}

type SyncCliOptions = {
  root: string; directory: string; positionals: string[];
  values: Record<string, string | boolean | undefined>;
  emit(text: string, structured?: unknown): void;
};

function interruption() {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  return { signal: controller.signal, dispose() {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  } };
}

export async function runSyncCommand(command: SyncCommand, options: SyncCliOptions) {
  const { root, directory, values, emit } = options;
  const [firstArg, secondArg] = options.positionals;
  const value = (key: string) => typeof values[key] === "string" ? values[key] : undefined;
  if (command === "hub serve") {
    const tokens = value("tokens-file");
    if (!tokens) throw new Error("Use --tokens-file with a private JSON project token file");
    const port = z.number().int().min(0).max(65535).parse(Number(value("port") ?? 0));
    const store = new SqliteHubStore(directory);
    const shutdown = interruption();
    try {
      const hub = await serveHub({ store, directory, host: value("host"), port, tokenFile: resolve(tokens) });
      try {
        emit(hub.url, { url: hub.url });
        if (!shutdown.signal.aborted) await new Promise<void>((done) => shutdown.signal.addEventListener("abort", () => done(), { once: true }));
      } finally { await hub.close(); }
    } finally {
      shutdown.dispose();
      store.close();
    }
    return;
  }

  const replica = new SyncReplica(directory, command === "publish" && values["dry-run"] === true);
  try {
    if (command === "remote add") {
      replica.addRemote(firstArg, secondArg);
      emit(`Configured evidence remote ${firstArg}`, { remote: firstArg });
      return;
    }
    const connect = async () => {
      const remote = replica.remote(value("remote"));
      const path = value("token-file") ?? process.env.EVIDENCE_TOKEN_FILE;
      if (!path) throw new Error("Use --token-file or EVIDENCE_TOKEN_FILE to select a private project token file");
      const client = new HubClient({ url: remote.url, token: readProjectToken(path) });
      replica.bind(remote.remote_id, await client.identity());
      return client;
    };

    if (command === "publish") {
      const all = values.all === true;
      if (all === Boolean(firstArg)) throw new Error("Use blackbox publish RUN or blackbox publish --all");
      const level = captureLevel.parse(value("level") ?? "verdict");
      const allowRawFrames = values["allow-raw-frames"] === true;
      if ((level === "frames") !== allowRawFrames) throw new Error("Frame publishing requires --level frames --allow-raw-frames");
      const runs = all ? replica.all(`SELECT run_id FROM run WHERE manifest_digest IS NOT NULL
        ORDER BY ended_wall_ns, run_id`).map((row) => id.parse(row.run_id)) : [id.parse(firstArg)];
      let client: HubClient | undefined;
      for (const run of runs) {
        const { publication, report, objects } = preparePublication({ root, directory, run, level, allowRawFrames });
        const scope = { verdict: "verdicts only", events: "verdicts and event timing", frames: "verdicts, event timing and screenshots" }[level];
        const warning = report.frameWarning ? `\n${report.frameWarning}` : "";
        process.stderr.write(values.json ? `${canonical(report)}\n`
          : `Sharing preview · ${report.proofCount} ${report.proofCount === 1 ? "proof" : "proofs"} · ${scope}${warning}\n`);
        if (values["dry-run"]) {
          emit("Prepared proof for sharing", { bundle: publication.bundleId, report });
          continue;
        }
        client ??= await connect();
        const receipt = await replica.publish(replica.remote(value("remote")).remote_id, client, publication, objects);
        emit("Proof shared", receipt);
      }
      return;
    }

    const remote = replica.remote(value("remote")).remote_id;
    if (command === "fetch") {
      const result = await replica.fetchObject(remote, firstArg, connect);
      writeFileSync(resolve(secondArg), result.bytes, { flag: "wx", mode: 0o600, flush: true });
      emit(result.cached ? "Opened saved attachment" : "Fetched attachment",
        { digest: firstArg, bytes: result.bytes.length, cached: result.cached });
      return;
    }

    if (command === "note add") {
      const note = noteSchema.parse(JSON.parse(readFileSync(resolve(firstArg), "utf8")));
      if (note.change.field === "link") {
        const url = new URL(note.change.value);
        url.username = url.password = url.search = url.hash = "";
        if (redactSharedText(url.href) !== url.href) throw new Error("The note link contains private text");
        note.change.value = url.href;
      } else if (note.change.field !== "pin") {
        note.change.value = redactSharedText(note.change.value);
      }
      const receipt = await (await connect()).appendNote(noteSchema.parse(note));
      if (receipt.kind !== "note" || receipt.id !== note.noteId) throw new Error("Hub returned a receipt for a different note");
      emit("Note saved", receipt);
      return;
    }

    const client = await connect();
    const pull = async () => {
      const result = await replica.pull(remote, client);
      emit(`Pulled ${result.snapshotProofs} proofs and ${result.entries} updates`, result);
      return result.position;
    };
    let position = await pull();
    if (values.watch) {
      const shutdown = interruption();
      try {
        while (!shutdown.signal.aborted) {
          const available = await client.wake(position, shutdown.signal);
          if (available > position) position = await pull();
        }
      } catch (error) {
        if (!shutdown.signal.aborted) throw error;
      } finally { shutdown.dispose(); }
    }
  } finally { replica.close(); }
}
