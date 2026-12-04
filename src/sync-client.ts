import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { z } from "zod";
import { canonical, digest, sha256 } from "./model.js";
import { chunkBytes, cursor, defaultPageSize, logPageSchema, maxObjectBytes, objectSchema, receiptSchema, scopeSchema,
  snapshotPageSchema, syncPaths } from "./sync-protocol.js";
import type { ObjectRef, Publication, SnapshotQuery, SyncNote } from "./sync-protocol.js";

export function hubUrl(text: string): URL {
  const url = new URL(text);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/") throw new Error("Use an HTTPS hub URL or loopback HTTP URL without a path");
  return url;
}

export function readProjectToken(path: string): string {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096 ||
        (process.getuid && info.uid !== process.getuid())) throw new Error("Use a private project token file owned by this user");
    const token = readFileSync(file, "utf8").trim();
    if (!/^[A-Za-z0-9._~+/-]{24,2048}={0,2}$/u.test(token)) throw new Error("Invalid project token file");
    return token;
  } finally { closeSync(file); }
}

const missingResponse = z.strictObject({ missing: z.array(objectSchema).max(10_000) });
const wakeResponse = z.strictObject({ position: cursor });
const maxJsonBytes = 32_000_000;

function uploadOffset(response: Response, size: number) {
  const offset = response.headers.get("Upload-Offset");
  const length = response.headers.get("Upload-Length");
  const complete = response.headers.get("Upload-Complete");
  if (offset === null || !/^\d+$/u.test(offset) || Number(offset) > size ||
      (complete !== "true" && complete !== "false") || (length !== null && length !== String(size)) ||
      (complete === "true" && Number(offset) !== size)) throw new Error("Hub returned invalid upload progress");
  return { offset: Number(offset), complete: complete === "true" };
}

async function boundedResponse(response: Response, limit: number) {
  const stated = response.headers.get("Content-Length");
  if (stated !== null && Number(stated) > limit) {
    await response.body?.cancel();
    throw new Error("Hub response exceeds the size limit");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > limit) {
          await reader.cancel();
          throw new Error("Hub response exceeds the size limit");
        }
        chunks.push(Buffer.from(chunk.value));
      }
    } finally { reader.releaseLock(); }
  }
  return Buffer.concat(chunks, size);
}

export class HubClient {
  readonly #token: string;
  readonly #url: URL;

  constructor(options: { url: string; token: string }) {
    this.#url = hubUrl(options.url);
    this.#token = options.token;
  }

  private async request(path: string, init?: RequestInit, acceptedStatus?: number): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${this.#token}`);
    const response = await fetch(new URL(path, this.#url), { ...init, headers, redirect: "error" });
    if (response.ok || response.status === acceptedStatus) return response;
    await response.body?.cancel();
    throw new Error(`Hub request failed (${response.status})`);
  }

  private async json<T>(schema: z.ZodType<T>, path: string, init?: RequestInit): Promise<T> {
    const response = await this.request(path, init);
    return schema.parse(JSON.parse((await boundedResponse(response, maxJsonBytes)).toString("utf8")));
  }

  private post<T>(schema: z.ZodType<T>, path: string, body: unknown) {
    return this.json(schema, path, { method: "POST", headers: { "Content-Type": "application/json" }, body: canonical(body) });
  }

  async missing(objects: ObjectRef[]) {
    const result = await this.post(missingResponse, syncPaths.missing, { objects });
    const requested = new Map(objects.map((object) => [object.digest, object.bytes]));
    for (const item of result.missing) {
      if (requested.get(item.digest) !== item.bytes) throw new Error("Hub returned an unexpected object");
      requested.delete(item.digest);
    }
    return result.missing;
  }

  async upload(object: ObjectRef, data: Uint8Array) {
    if (data.byteLength !== object.bytes || sha256(data) !== object.digest) throw new Error("Local object does not match its digest");
    const path = syncPaths.blob + digest.parse(object.digest);
    let progress = uploadOffset(await this.request(path, { method: "HEAD" }), object.bytes);
    let stalled = 0;
    while (!progress.complete) {
      const start = progress.offset;
      const bytes = new Uint8Array(data.subarray(start, start + chunkBytes));
      const response = await this.request(path, { method: "PUT", body: bytes,
        headers: { "Upload-Offset": String(start), "Upload-Length": String(object.bytes), "Content-Type": "application/octet-stream" } }, 409);
      await response.body?.cancel();
      progress = uploadOffset(response, object.bytes);
      stalled = progress.offset > start || progress.complete ? 0 : stalled + 1;
      if (stalled >= 3) throw new Error("Hub upload did not advance");
    }
  }

  async fetchObject(hash: string) {
    const response = await this.request(syncPaths.blob + digest.parse(hash));
    const bytes = await boundedResponse(response, maxObjectBytes);
    if (sha256(bytes) !== hash) throw new Error("Downloaded object does not match its digest");
    return bytes;
  }

  commit(publication: Publication) { return this.post(receiptSchema, syncPaths.bundles, publication); }
  appendNote(note: SyncNote) { return this.post(receiptSchema, syncPaths.notes, note); }
  identity() { return this.json(scopeSchema, syncPaths.identity); }

  pull(after: number, limit = defaultPageSize) {
    const params = new URLSearchParams({ after: String(after), limit: String(limit) });
    return this.json(logPageSchema, `${syncPaths.log}?${params}`);
  }

  snapshot(query: SnapshotQuery) {
    const params = new URLSearchParams({ limit: String(query.limit) });
    if (query.at !== undefined) params.set("at", String(query.at));
    if (query.after !== undefined) params.set("after", query.after);
    return this.json(snapshotPageSchema, `${syncPaths.snapshot}?${params}`);
  }

  async wake(after: number, signal?: AbortSignal) {
    const params = new URLSearchParams({ after: String(after) });
    return (await this.json(wakeResponse, `${syncPaths.wake}?${params}`, { signal })).position;
  }
}
