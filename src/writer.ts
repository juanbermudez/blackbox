import { Worker } from "node:worker_threads";
import { z } from "zod";
import { limits } from "./model.js";
import type { Entry } from "./model.js";
import type { StoreOptions } from "./store.js";

const reply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export class EvidenceWriter {
  private readonly worker: Worker;
  private readonly capacity: number;
  private readonly maxBytes: number;
  private readonly queue: Entry[] = [];
  private bytes = 0;
  private inFlight = 0;
  private inFlightBytes = 0;
  private dropped = 0;
  private scheduled = false;
  private busy = false;
  private closed = false;
  private failure: Error | undefined;
  private waiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(options: StoreOptions & { runId: string; capacity?: number; maxBytes?: number }) {
    this.capacity = z.number().int().min(1).max(4096).parse(options.capacity ?? 256);
    this.maxBytes = z.number().int().min(1).max(limits.runBytes).parse(options.maxBytes ?? 8_000_000);
    this.worker = new Worker(new URL("./writer-worker.js", import.meta.url), { workerData: options });
    this.worker.on("message", (message: unknown) => {
      const result = reply.safeParse(message);
      if (!result.success) { this.fail(new Error("Invalid reply from evidence writer")); return; }
      if (!result.data.ok) { this.fail(new Error(result.data.error)); return; }
      this.busy = false;
      this.inFlight = 0;
      this.inFlightBytes = 0;
      this.schedule();
    });
    this.worker.on("error", (error) => this.fail(error));
    this.worker.on("exit", (code) => {
      if (!this.closed || this.busy) this.fail(new Error(`Evidence writer stopped with exit code ${code}`));
    });
  }

  enqueue(item: Entry): boolean {
    if (this.closed) throw new Error("Evidence writer is closed");
    if (this.failure) throw this.failure;
    const size = item.kind === "screenshot" || item.kind === "ring-frame" ? item.data.byteLength : Buffer.byteLength(JSON.stringify(item));
    if (this.inFlight + this.queue.length >= this.capacity || this.inFlightBytes + this.bytes + size > this.maxBytes) {
      this.noteDropped();
      return false;
    }
    this.queue.push(structuredClone(item));
    this.bytes += size;
    this.schedule();
    return true;
  }

  noteDropped(count = 1): void {
    if (this.closed) throw new Error("Evidence writer is closed");
    if (this.failure) throw this.failure;
    this.dropped += z.number().int().positive().parse(count);
    this.schedule();
  }

  flush(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (!this.queue.length && !this.dropped && !this.busy) return Promise.resolve();
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async close(): Promise<void> {
    this.closed = true;
    try { await this.flush(); } finally { await this.worker.terminate(); }
  }

  private fail(error: Error) {
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  private schedule() {
    if (this.scheduled || this.busy || this.failure) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (this.failure) return;
      const entries = this.queue.splice(0);
      const dropped = this.dropped;
      if (!entries.length && !dropped) {
        for (const waiter of this.waiters.splice(0)) waiter.resolve();
        return;
      }
      this.busy = true;
      this.inFlight = entries.length;
      this.inFlightBytes = this.bytes;
      this.bytes = 0;
      this.dropped = 0;
      this.worker.postMessage({ entries, dropped });
    });
  }
}
