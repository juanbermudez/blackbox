import { once } from "node:events";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { digest, featureId, sha256 } from "./model.js";
import { openHubFolder } from "./sync-folder.js";
import type { UploadState } from "./sync-folder.js";
import {
  chunkBytes, cursor, defaultPageSize, maxObjectBytes, noteSchema, objectSchema, pageSize, publicationSchema,
  scopeSchema, SyncError, syncPaths,
} from "./sync-protocol.js";
import type { HubStore, Scope } from "./sync-protocol.js";

const tokenBytes = 64 * 1024;
const tokenPattern = /^[A-Za-z0-9._~+/-]{1,2048}={0,2}$/u;
const tokenSchema = z.array(scopeSchema.extend({
  token: z.string().regex(tokenPattern),
  access: z.enum(["read", "write", "read-write"]),
})).max(256);
const missingSchema = z.strictObject({ objects: z.array(objectSchema).max(10_000) });
const publicationBytes = 4 * chunkBytes;
const noteBytes = 16 * 1024;
const rejectedBodyDrainBytes = 64 * 1024;
const wakeMs = 25_000;
const maxHeld = 32;
const maxHeldPerScope = 16;
const maxActive = 64;
const decoder = new TextDecoder("utf-8", { fatal: true });

type Access = "read" | "write";
type Credential = { scope: Scope; access: Access | "read-write" };
type HubOptions = { store: HubStore; directory: string; tokenFile: string; host?: string; port?: number };

const problems: Record<number, string> = {
  400: "Invalid request",
  401: "A valid project token is required",
  403: "Project token does not allow this operation",
  404: "Resource not found",
  405: "Method not allowed",
  409: "Request conflicts with the current hub state",
  413: "Request exceeds its size limit",
  416: "Requested range is out of bounds",
  422: "Hub could not accept the request",
  429: "Too many active requests",
  500: "Unable to serve the hub request",
};

function check<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new SyncError(400, problems[400]);
  return result.data;
}

function readJson(bytes: Buffer): unknown {
  return JSON.parse(decoder.decode(bytes));
}

async function readCredentials(path: string) {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > tokenBytes) {
        throw new Error("Unsafe project token file");
      }
      const bytes = await handle.readFile();
      if (bytes.length > tokenBytes) throw new Error("Project token file is too large");
      const credentials = new Map<string, Credential>();
      for (const { token, organization, project, access } of check(tokenSchema, readJson(bytes))) {
        const key = sha256(token);
        if (credentials.has(key)) throw new Error("Duplicate project token");
        credentials.set(key, { scope: { organization, project }, access });
      }
      return credentials;
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error("Project token file must be an owner-only regular file with valid, unique project tokens");
  }
}

function authorize(request: IncomingMessage, credentials: ReadonlyMap<string, Credential>) {
  const values = request.headersDistinct.authorization;
  const match = values?.length === 1 ? /^Bearer (.+)$/iu.exec(values[0]) : null;
  const token = match?.[1];
  const credential = token && tokenPattern.test(token) ? credentials.get(sha256(token)) : undefined;
  if (!credential) throw new SyncError(401, problems[401]);
  return credential;
}

function json(response: ServerResponse, status: number, value: unknown) {
  if (response.destroyed) return;
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  response.end(body);
}

function problem(response: ServerResponse, status: number, message = problems[status]) {
  if (status === 401) response.setHeader("WWW-Authenticate", "Bearer");
  json(response, status, { error: message });
}

function allow(request: IncomingMessage, response: ServerResponse, methods: string[]) {
  if (methods.some((method) => request.method === method)) return true;
  response.setHeader("Allow", methods.join(", "));
  response.setHeader("Connection", "close");
  problem(response, 405);
  return false;
}

function requireAccess(credential: Credential, access: Access) {
  if (credential.access !== "read-write" && credential.access !== access) throw new SyncError(403, problems[403]);
}

function header(request: IncomingMessage, key: string) {
  const values = request.headersDistinct[key];
  if (values && values.length !== 1) throw new SyncError(400, problems[400]);
  return values?.[0];
}

function integer(value: string) {
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) throw new SyncError(400, problems[400]);
  return check(cursor, Number(value));
}

function requestTarget(target = "") {
  if (!target.startsWith("/") || target.length > 4_096 || target.includes("#")) {
    throw new SyncError(400, problems[400]);
  }
  const split = target.indexOf("?");
  return split < 0
    ? { path: target, query: new URLSearchParams() }
    : { path: target.slice(0, split), query: new URLSearchParams(target.slice(split + 1)) };
}

function queryKeys(query: URLSearchParams, ...allowed: string[]) {
  const seen = new Set<string>();
  for (const key of query.keys()) {
    if (!allowed.includes(key) || seen.has(key)) throw new SyncError(400, problems[400]);
    seen.add(key);
  }
}

function queryNumber(query: URLSearchParams, key: string) {
  const value = query.get(key);
  return value === null ? undefined : integer(value);
}

function requireEmptyBody(request: IncomingMessage) {
  if (header(request, "transfer-encoding") || integer(header(request, "content-length") ?? "0") !== 0) {
    throw new SyncError(400, problems[400]);
  }
}

async function readBody(request: IncomingMessage, limit: number) {
  const length = integer(header(request, "content-length") ?? "0");
  const drainLimit = limit + rejectedBodyDrainBytes;
  if (length > drainLimit) throw new SyncError(413, problems[413]);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new SyncError(400, problems[400]);
    size += chunk.length;
    // Drain small overruns so a client still sending the body can receive the 413.
    if (size > drainLimit) throw new SyncError(413, problems[413]);
    if (length <= limit && size <= limit) chunks.push(chunk);
  }
  if (!request.complete) throw new SyncError(400, "Incomplete request body");
  if (size > limit) throw new SyncError(413, problems[413]);
  return Buffer.concat(chunks, size);
}

async function control<T>(request: IncomingMessage, limit: number, schema: z.ZodType<T>) {
  const bytes = await readBody(request, limit);
  let value: unknown;
  try {
    value = readJson(bytes);
  } catch {
    throw new SyncError(400, problems[400]);
  }
  return check(schema, value);
}

function setUploadHeaders(response: ServerResponse, state: UploadState) {
  response.setHeader("Upload-Offset", state.offset);
  response.setHeader("Upload-Complete", String(state.complete));
  if (state.length !== undefined) response.setHeader("Upload-Length", state.length);
}

export async function serveHub(options: HubOptions): Promise<{ url: string; close(): Promise<void> }> {
  const { store, directory, tokenFile, host = "127.0.0.1", port = 0 } = options;
  const credentials = await readCredentials(tokenFile);
  const folder = await openHubFolder(directory, store);
  const waiters = new Map<string, Set<(position: number) => void>>();
  const scopeKey = (scope: Scope) => JSON.stringify([scope.organization, scope.project]);
  let held = 0;

  async function wake(scope: Scope, after: number, response: ServerResponse) {
    if (response.destroyed) return;
    const key = scopeKey(scope);
    const group = waiters.get(key) ?? new Set<(position: number) => void>();
    if (held >= maxHeld || group.size >= maxHeldPerScope) throw new SyncError(429, problems[429]);

    let settle!: (position: number | null) => void;
    const notice = new Promise<number | null>((resolve) => { settle = resolve; });
    const notify = (position: number) => { if (position > after) settle(position); };
    const disconnected = () => settle(null);
    group.add(notify);
    waiters.set(key, group);
    held++;
    response.once("close", disconnected);
    const timer = setTimeout(disconnected, wakeMs);
    try {
      // Subscribe before reading the durable cursor so a commit during the read is visible.
      const current = await store.currentPosition(scope);
      const position = current > after ? current : await notice;
      if (!response.destroyed) json(response, 200, { position: position ?? await store.currentPosition(scope) });
    } finally {
      clearTimeout(timer);
      response.off("close", disconnected);
      group.delete(notify);
      held--;
      if (group.size === 0) waiters.delete(key);
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const credential = authorize(request, credentials);
    const { scope } = credential;
    const { path, query } = requestTarget(request.url);

    switch (path) {
      case syncPaths.identity:
        if (!allow(request, response, ["GET"])) return;
        requireEmptyBody(request);
        queryKeys(query);
        json(response, 200, scope);
        return;

      case syncPaths.missing:
        if (!allow(request, response, ["POST"])) return;
        requireAccess(credential, "write");
        queryKeys(query);
        json(response, 200, { missing: await store.missing(scope, (await control(request, chunkBytes, missingSchema)).objects) });
        return;

      case syncPaths.bundles:
      case syncPaths.notes: {
        if (!allow(request, response, ["POST"])) return;
        requireAccess(credential, "write");
        queryKeys(query);
        const receipt = path === syncPaths.bundles
          ? await store.commit(scope, await control(request, publicationBytes, publicationSchema))
          : await store.appendNote(scope, await control(request, noteBytes, noteSchema));
        for (const notify of waiters.get(scopeKey(scope)) ?? []) notify(receipt.position);
        json(response, 200, receipt);
        return;
      }

      case syncPaths.log: {
        if (!allow(request, response, ["GET"])) return;
        requireAccess(credential, "read");
        requireEmptyBody(request);
        queryKeys(query, "after", "limit");
        const after = queryNumber(query, "after") ?? 0;
        const limit = check(pageSize, queryNumber(query, "limit") ?? defaultPageSize);
        json(response, 200, await store.pull(scope, { after, limit }));
        return;
      }

      case syncPaths.snapshot: {
        if (!allow(request, response, ["GET"])) return;
        requireAccess(credential, "read");
        requireEmptyBody(request);
        queryKeys(query, "at", "after", "limit");
        const at = queryNumber(query, "at");
        const after = query.get("after");
        const limit = check(pageSize, queryNumber(query, "limit") ?? defaultPageSize);
        json(response, 200, await store.snapshot(scope, { at, after: after === null ? undefined : check(featureId.max(400), after), limit }));
        return;
      }

      case syncPaths.wake:
        if (!allow(request, response, ["GET"])) return;
        requireAccess(credential, "read");
        requireEmptyBody(request);
        queryKeys(query, "after");
        await wake(scope, queryNumber(query, "after") ?? 0, response);
        return;
    }

    if (!path.startsWith(syncPaths.blob)) throw new SyncError(404, problems[404]);
    const parsedDigest = digest.safeParse(path.slice(syncPaths.blob.length));
    if (!parsedDigest.success) throw new SyncError(404, problems[404]);
    const hash = parsedDigest.data;
    if (!allow(request, response, ["GET", "HEAD", "PUT"])) return;
    queryKeys(query);
    if (request.method === "GET") {
      requireAccess(credential, "read");
      requireEmptyBody(request);
      const file = await store.canReadObject(scope, hash) ? await folder.read(scope, hash) : undefined;
      if (!file) throw new SyncError(404, problems[404]);
      try {
        const { size } = await file.stat();
        response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": size });
        await pipeline(file.createReadStream({ autoClose: false }), response);
      } finally {
        await file.close();
      }
      return;
    }

    requireAccess(credential, "write");
    if (request.method === "HEAD") {
      requireEmptyBody(request);
      setUploadHeaders(response, await folder.head(scope, hash));
      response.writeHead(200).end();
      return;
    }

    const offset = integer(header(request, "upload-offset") ?? "");
    const length = integer(header(request, "upload-length") ?? "");
    if (length > maxObjectBytes) throw new SyncError(413, problems[413]);
    const bytes = await readBody(request, chunkBytes);
    const upload = await folder.put(scope, hash, offset, length, bytes);
    setUploadHeaders(response, upload.state);
    if (upload.status === 204) response.writeHead(204).end();
    else problem(response, upload.status, upload.status === 422 ? "Upload digest does not match" : undefined);
  }

  const active = new Set<Promise<void>>();
  const server = createServer({
    maxHeaderSize: 8_192, headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1_000,
  }, (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (active.size >= maxActive) {
      response.setHeader("Connection", "close");
      problem(response, 429);
      return;
    }
    const work = handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
      } else {
        if (!request.readableEnded) response.setHeader("Connection", "close");
        problem(response, error instanceof SyncError ? error.status : 500);
      }
    });
    active.add(work);
    void work.then(() => { active.delete(work); });
  });
  server.maxConnections = 128;
  const listening = once(server, "listening");
  server.listen(port, host);
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Hub did not bind a TCP port");
  const hostname = address.family === "IPv6" ? `[${address.address}]` : address.address;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${hostname}:${address.port}`,
    close() {
      return closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error) reject(error); else resolve(); });
        server.closeAllConnections();
      }).then(async () => { await Promise.all(active); });
    },
  };
}
