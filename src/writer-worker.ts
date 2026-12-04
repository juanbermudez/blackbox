import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { id } from "./model.js";
import { EvidenceStore } from "./store.js";

const options = z.object({ directory: z.string(), root: z.string(), keyFile: z.string().optional(), runId: id }).parse(workerData);
const store = new EvidenceStore(options);
const port = parentPort;
if (!port) throw new Error("Evidence writer needs a worker port");
port.on("message", ({ entries, dropped }) => {
  try {
    if (dropped) store.append(options.runId, [], dropped);
    store.append(options.runId, entries);
    port.postMessage({ ok: true });
  } catch (error) {
    // An unsuccessful batch must not be mistaken for a complete capture.
    try { store.append(options.runId, [], entries.length); } catch { /* keep the original failure */ }
    port.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
