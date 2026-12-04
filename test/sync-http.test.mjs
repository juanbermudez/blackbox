import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { sha256 } from "../dist/model.js";
import { serveHub } from "../dist/sync-http.js";
import { chunkBytes, logPageSchema, maxObjectBytes, receiptSchema, snapshotPageSchema, syncPaths } from "../dist/sync-protocol.js";
import { SqliteHubStore } from "../dist/sync-sqlite.js";

const primary = { organization: "org", project: "project" };
const neighbor = { organization: "org", project: "other-project" };
const credentials = [
  { ...primary, access: "read-write", token: randomBytes(24).toString("base64url") },
  { ...primary, access: "write", token: randomBytes(24).toString("base64url") },
  { ...primary, access: "read", token: randomBytes(24).toString("base64url") },
  { ...neighbor, access: "read-write", token: randomBytes(24).toString("base64url") },
];
const [both, writer, reader, other] = credentials.map(({ token }) => token);
const unknownToken = randomBytes(24).toString("base64url");

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "evidence-sync-http-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "evidence-sync-http-"));
  const directory = join(root, "hub");
  const tokenFile = join(root, "tokens.json");
  let store;
  let hub;
  t.after(async () => {
    await hub?.close();
    store?.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(tokenFile, JSON.stringify(credentials), { mode: 0o600 });
  async function restart() {
    await hub?.close();
    store?.close();
    store = new SqliteHubStore(directory);
    hub = await serveHub({ store, directory, tokenFile });
    assert.equal(new URL(hub.url).hostname, "127.0.0.1");
  }
  await restart();
  return {
    restart,
    get store() { return store; },
    get hub() { return hub; },
    request(path, token = both, init) {
      const headers = new Headers(init?.headers);
      if (token) headers.set("Authorization", `Bearer ${token}`);
      return fetch(hub.url + path, { ...init, headers });
    },
  };
}

function post(body) {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

async function problem(response, status) {
  assert.equal(response.status, status);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.equal(typeof body.error, "string");
  for (const secret of [both, reader, writer, other, unknownToken]) assert.ok(!body.error.includes(secret));
}

function upload(path, fixture, { offset = 0, length, body, token = writer }) {
  return fixture.request(path, token, { method: "PUT", headers: { "Upload-Offset": offset, "Upload-Length": length }, body });
}

function progress(response, status, offset, complete, length) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("Upload-Offset"), String(offset));
  assert.equal(response.headers.get("Upload-Complete"), String(complete));
  assert.equal(response.headers.get("Upload-Length"), length === undefined ? null : String(length));
}

function proof(feature) {
  return {
    feature, proof: feature.split("#")[1], recipeDigest: sha256("recipe"), commit: "a".repeat(40), dirty: false,
    instance: "fixture", run: "run", runState: "sealed", eventsLost: 0, verdict: "verified-live", prerequisite: null,
    passed: 0, steps: 0, slowestFrameMs: null, frameBudgetMs: 50, errorCount: 0, labels: [], moments: [],
  };
}

function bundle(attachments = []) {
  return { version: 1, bundleId: sha256("fixture-bundle"), proofs: [proof("app#alpha"), proof("app#beta")], attachments };
}

function note(noteId) {
  return { noteId, target: { kind: "feature", id: "app#alpha" }, change: { field: "triage", value: "open" } };
}

test("hub validates private token configuration before listening", async (t) => {
  const root = await temporary(t);
  const directory = join(root, "hub");
  const tokenFile = join(root, "tokens.json");
  const store = new SqliteHubStore(":memory:");
  t.after(() => store.close());
  const options = { directory, tokenFile, store };
  const tokenError = /owner-only regular file with valid, unique project tokens/u;
  await writeFile(tokenFile, JSON.stringify(credentials), { mode: 0o600 });
  await chmod(tokenFile, 0o644);
  await assert.rejects(serveHub(options), tokenError);
  await chmod(tokenFile, 0o600);
  for (const invalid of [
    { tokens: credentials },
    [{ ...credentials[0], unrecognized: true }],
    [{ ...credentials[0], organization: "../outside" }],
    [{ ...credentials[0], access: "admin" }],
    [credentials[0], { ...credentials[0], project: "other" }],
  ]) {
    await writeFile(tokenFile, JSON.stringify(invalid));
    await assert.rejects(serveHub(options), tokenError);
  }
  await writeFile(tokenFile, JSON.stringify(credentials));
  const link = join(root, "link.json");
  await symlink(tokenFile, link);
  await assert.rejects(serveHub({ ...options, tokenFile: link }), tokenError);
  await mkdir(directory, { mode: 0o700 });
  await chmod(directory, 0o755);
  await assert.rejects(serveHub(options), /owner-only directory/u);
});

test("hub authenticates each route, derives its scope, and rejects excess control data", async (t) => {
  const f = await fixture(t);
  const path = syncPaths.blob + sha256("private");
  const routes = [
    [syncPaths.identity, {}], [syncPaths.log, {}], [syncPaths.snapshot, {}], [syncPaths.wake, {}], [path, {}],
    [syncPaths.missing, post({ objects: [] })], [syncPaths.bundles, post(bundle())], [syncPaths.notes, post(note("first"))],
    [path, { method: "PUT" }],
  ];
  for (const [route, init] of routes) await problem(await f.request(route, unknownToken, init), 401);
  const unauthenticatedHead = await f.request(path, null, { method: "HEAD" });
  assert.equal(unauthenticatedHead.status, 401);
  assert.equal(unauthenticatedHead.headers.get("Upload-Offset"), null);
  for (const token of [both, reader, writer]) {
    assert.deepEqual(await (await f.request(syncPaths.identity, token)).json(), primary);
  }
  assert.deepEqual(await (await f.request(syncPaths.identity, other)).json(), neighbor);
  for (const route of [syncPaths.log, syncPaths.snapshot, syncPaths.wake, path]) {
    await problem(await f.request(route, writer), 403);
  }
  for (const [route, init] of routes.slice(5)) await problem(await f.request(route, reader, init), 403);
  assert.equal((await f.request(path, reader, { method: "HEAD" })).status, 403);

  for (const route of [syncPaths.identity, syncPaths.log, syncPaths.snapshot, syncPaths.wake, path]) {
    await problem(await f.request(route + "?project=other-project"), 400);
  }
  const scope = { organization: "org", project: "other-project" };
  for (const [route, value] of [
    [syncPaths.missing, { objects: [] }], [syncPaths.bundles, bundle()], [syncPaths.notes, note("first")],
  ]) await problem(await f.request(route, writer, post({ ...value, scope })), 400);
  for (const suffix of ["?after=-1", "?after=1&after=2", "?limit=101", "?limit=", "?after=9007199254740992"]) {
    await problem(await f.request(syncPaths.log + suffix, reader), 400);
  }
  await problem(await f.request(syncPaths.snapshot + "?after=invalid", reader), 400);
  await problem(await f.request(syncPaths.notes, writer, { method: "POST", body: "{" }), 400);
  await problem(await f.request(syncPaths.notes, writer, { method: "POST", body: Buffer.alloc(16 * 1024 + 1) }), 413);
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(16 * 1024 + 1)); controller.close(); },
  });
  await problem(await f.request(syncPaths.notes, writer, { method: "POST", body: stream, duplex: "half" }), 413);
  const wrongMethod = await f.request(syncPaths.log, both, post({}));
  assert.equal(wrongMethod.headers.get("Allow"), "GET");
  await problem(wrongMethod, 405);
  await problem(await f.request("/v1/unknown"), 404);
});

test("hub resumes interrupted chunks on restart and gates reads on published references", async (t) => {
  const f = await fixture(t);
  const data = Buffer.alloc(chunkBytes + 8, "x");
  const length = data.length;
  const object = { digest: sha256(data), bytes: length };
  const path = syncPaths.blob + object.digest;
  const publication = bundle([{ ...object, kind: "events", contentType: "application/json" }]);
  const head = (token = writer) => f.request(path, token, { method: "HEAD" });
  const missing = async (token) => (await f.request(syncPaths.missing, token, post({ objects: [object] }))).json();
  assert.deepEqual(await missing(writer), { missing: [object] });
  await problem(await f.request(syncPaths.bundles, writer, post(publication)), 409);
  progress(await head(), 200, 0, false);
  await problem(await upload(path, f, { length: maxObjectBytes + 1, body: "x" }), 413);
  await problem(await upload(path, f, { length, body: data }), 413);

  const concurrent = await Promise.all(Array.from({ length: 2 }, () =>
    upload(path, f, { length, body: data.subarray(0, chunkBytes) })));
  const [accepted, conflict] = concurrent.sort((left, right) => left.status - right.status);
  progress(accepted, 204, chunkBytes, false, length);
  progress(conflict, 409, chunkBytes, false, length);
  await problem(conflict, 409);
  const changedLength = await upload(path, f, { offset: chunkBytes, length: length + 1, body: "x" });
  progress(changedLength, 409, chunkBytes, false, length);
  await problem(changedLength, 409);
  const overrun = await upload(path, f, { offset: chunkBytes, length, body: "too large" });
  progress(overrun, 416, chunkBytes, false, length);
  await problem(overrun, 416);
  progress(await head(other), 200, 0, false);
  await problem(await f.request(path, reader), 404);

  const { hostname, port } = new URL(f.hub.url);
  const socket = createConnection({ host: hostname, port: Number(port) });
  const closed = once(socket, "close");
  await once(socket, "connect");
  socket.resume();
  socket.end([
    `PUT ${path} HTTP/1.1`, `Host: ${hostname}:${port}`, `Authorization: Bearer ${writer}`,
    `Upload-Offset: ${chunkBytes}`, `Upload-Length: ${length}`, "Content-Length: 8", "Connection: close", "", "xx",
  ].join("\r\n"));
  await closed;
  await f.restart();
  progress(await head(), 200, chunkBytes, false, length);
  assert.deepEqual(await missing(writer), { missing: [object] });
  progress(await upload(path, f, { offset: chunkBytes, length, body: data.subarray(chunkBytes) }), 204, length, true, length);
  progress(await head(), 200, length, true, length);
  progress(await upload(path, f, { offset: chunkBytes, length, body: data.subarray(chunkBytes) }), 204, length, true, length);
  assert.deepEqual(await missing(writer), { missing: [] });
  assert.deepEqual(await missing(other), { missing: [object] });
  await problem(await f.request(path, reader), 404);

  const receipt = receiptSchema.parse(await (await f.request(syncPaths.bundles, writer, post(publication))).json());
  assert.equal(receipt.position, 1);
  assert.deepEqual(await (await f.request(syncPaths.bundles, writer, post(publication))).json(), receipt);
  await problem(await f.request(path, other), 404);
  const blob = await f.request(path, reader);
  assert.equal(blob.status, 200);
  assert.equal(blob.headers.get("Content-Type"), "application/octet-stream");
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), data);

  const annotation = note("second");
  const noteReceipt = receiptSchema.parse(await (await f.request(syncPaths.notes, writer, post(annotation))).json());
  assert.equal(noteReceipt.position, 2);
  const log = logPageSchema.parse(await (await f.request(syncPaths.log + "?after=1&limit=1", reader)).json());
  assert.deepEqual(log, { entries: [{ kind: "note", note: annotation, receipt: noteReceipt }], cursor: 2, head: 2 });
  assert.deepEqual(await (await f.request(syncPaths.log, other)).json(), { entries: [], cursor: 0, head: 0 });
  const first = snapshotPageSchema.parse(await (await f.request(syncPaths.snapshot + "?at=1&limit=1", reader)).json());
  assert.equal(first.cursor, 1);
  assert.equal(first.next, "app#alpha");
  assert.deepEqual(first.entries.map(({ proof }) => proof.feature), ["app#alpha"]);
  const next = snapshotPageSchema.parse(await (await f.request(syncPaths.snapshot + "?at=1&after=app%23alpha&limit=1", reader)).json());
  assert.equal(next.next, null);
  assert.deepEqual(next.entries.map(({ proof }) => proof.feature), ["app#beta"]);
});

test("a digest failure resets the upload, and HEAD recovers a completed file after registration fails", async (t) => {
  const f = await fixture(t);
  const object = { digest: sha256("good"), bytes: 4 };
  const path = syncPaths.blob + object.digest;
  const wrong = await upload(path, f, { length: 4, body: "evil" });
  progress(wrong, 422, 0, false);
  await problem(wrong, 422);
  progress(await f.request(path, writer, { method: "HEAD" }), 200, 0, false);

  f.store.registerObject = async () => { throw new Error("Synthetic interruption before registration"); };
  await problem(await upload(path, f, { length: 4, body: "good" }), 500);
  await f.restart();
  assert.deepEqual(await f.store.missing(primary, [object]), [object]);
  progress(await f.request(path, writer, { method: "HEAD" }), 200, 4, true, 4);
  assert.deepEqual(await f.store.missing(primary, [object]), []);
  await problem(await f.request(path, reader), 404);

  const empty = syncPaths.blob + sha256("");
  progress(await upload(empty, f, { length: 0, body: Buffer.alloc(0) }), 204, 0, true, 0);
  progress(await f.request(empty, writer, { method: "HEAD" }), 200, 0, true, 0);
});

test("wake isolates scopes, observes racing commits, and releases disconnected waiters", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request(syncPaths.notes, other, post(note("other-one")))).status, 200);
  const current = f.store.currentPosition.bind(f.store);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.store.currentPosition = async (scope) => {
    const value = await current(scope);
    entered.resolve();
    await release.promise;
    return value;
  };
  const wake = syncPaths.wake + "?after=0";
  const waiting = f.request(wake, reader).then((response) => response.json());
  await entered.promise;
  try {
    assert.equal((await f.request(syncPaths.notes, other, post(note("other-two")))).status, 200);
    assert.equal((await f.request(syncPaths.bundles, writer, post(bundle()))).status, 200);
  } finally {
    release.resolve();
  }
  assert.deepEqual(await waiting, { position: 1 });
  f.store.currentPosition = current;
  assert.deepEqual(await (await f.request(syncPaths.wake + "?after=1", other)).json(), { position: 2 });

  const slots = 16;
  const subscribed = Promise.withResolvers();
  let count = 0;
  f.store.currentPosition = (scope) => {
    if (++count === slots) subscribed.resolve();
    return current(scope);
  };
  const controller = new AbortController();
  const held = Array.from({ length: slots }, () => f.request(syncPaths.wake + "?after=1", reader, { signal: controller.signal }));
  const aborted = Promise.allSettled(held);
  await subscribed.promise;
  await problem(await f.request(syncPaths.wake + "?after=1", reader), 429);
  controller.abort();
  assert.ok((await aborted).every(({ reason }) => reason?.name === "AbortError"));

  const next = Promise.withResolvers();
  f.store.currentPosition = (scope) => { next.resolve(); return current(scope); };
  const newWaiter = f.request(syncPaths.wake + "?after=1", reader);
  const state = await Promise.race([next.promise.then(() => "waiting"), newWaiter.then((response) => response.status)]);
  // Socket close callbacks can run after the local fetch promises are rejected.
  let responsePromise = newWaiter;
  if (state === 429) {
    await problem(await newWaiter, 429);
    await delay(25);
    const retry = Promise.withResolvers();
    f.store.currentPosition = (scope) => { retry.resolve(); return current(scope); };
    responsePromise = f.request(syncPaths.wake + "?after=1", reader);
    assert.equal(await Promise.race([retry.promise.then(() => "waiting"), responsePromise.then((response) => response.status)]), "waiting");
  } else {
    assert.equal(state, "waiting");
  }
  assert.equal((await f.request(syncPaths.notes, writer, post(note("wake-again")))).status, 200);
  assert.deepEqual(await (await responsePromise).json(), { position: 2 });
});
