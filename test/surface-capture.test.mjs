import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { captureDatabase } from "../dist/database-capture.js";
import { captureHttp } from "../dist/http-capture.js";
import { entry, limits } from "../dist/model.js";
import { captureTerminal } from "../dist/terminal-capture.js";

function collector(accepted = true) {
  const entries = [];
  const samples = [];
  return {
    entries, samples,
    sink: {
      enqueue(item) {
        const parsed = entry.parse(item);
        (parsed.kind === "sample" ? samples : entries).push(parsed);
        return accepted;
      },
    },
  };
}

function summary(item, expected) {
  assert.equal(item.kind, "event");
  const { durationMs, ...fields } = JSON.parse(item.summary);
  assert.ok(Number.isFinite(durationMs) && durationMs >= 0);
  assert.deepEqual(fields, expected);
}

function assertPrivate(entries, secrets) {
  const evidence = JSON.stringify(entries);
  for (const secret of secrets) assert.ok(!evidence.includes(secret), "Private fixture data reached evidence");
}

test("terminal passes literal args, environment and stdin to a real child and records only its result", async (t) => {
  const { entries, samples, sink } = collector(false);
  const dir = mkdtempSync(join(tmpdir(), "surface-stdin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secretInput = "PRIVATE_TERMINAL_INPUT";
  const secretEnv = "PRIVATE_TERMINAL_ENV";
  const arg = 'PRIVATE_TERMINAL_ARG; echo $(printf interpolated) | cat';
  const path = join(dir, "input");
  writeFileSync(path, secretInput);
  const stdin = openSync(path, "r");
  t.after(() => closeSync(stdin));

  const result = await captureTerminal({
    sink, stepNo: 2, command: process.execPath, cwd: dir, stdin, output: "ignore", env: { FIXTURE: secretEnv },
    args: ["-e", `
      const input = require("node:fs").readFileSync(0, "utf8");
      process.stdout.write(input);
      process.stderr.write(process.env.FIXTURE);
      process.exitCode = input === "PRIVATE_TERMINAL_INPUT" && process.env.FIXTURE === "PRIVATE_TERMINAL_ENV" &&
        process.argv[1] === 'PRIVATE_TERMINAL_ARG; echo $(printf interpolated) | cat' ? 7 : 99;
    `, arg],
  });
  assert.deepEqual(result, { code: 7, signal: null });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, "timing");
  assert.equal(entries[0].stepNo, 2);
  assert.equal(entries[0].capture, undefined);
  summary(entries[0], { surface: "cli", code: 7, signal: null });
  assert.deepEqual(samples.map(({ unit, stepNo, value }) => [unit, stepNo, value]),
    [["terminal_ms", 2, JSON.parse(entries[0].summary).durationMs]]);
  assertPrivate(entries, [secretInput, secretEnv, arg, dir, process.execPath]);
});

test("opt-in terminal timing transcript uses bounded asciicast v3 delta events without output text", async () => {
  const { entries, sink } = collector();
  const result = await captureTerminal({
    sink, command: process.execPath, stdin: "ignore", output: "ignore", transcript: "timing",
    args: ["-e", `
      let i = 0;
      const timer = setInterval(() => {
        (i % 2 ? process.stdout : process.stderr).write("PRIVATE_OUTPUT");
        if (++i === 160) clearInterval(timer);
      }, 3);
    `],
  });
  assert.deepEqual(result, { code: 0, signal: null });
  assert.equal(entries.length, 1);
  const { type, capture } = entries[0];
  assert.equal(type, "transcript");
  assert.equal(capture.source, "transcript");
  assert.equal(capture.truncated, true);
  assert.ok(Buffer.byteLength(capture.text) <= limits.captureBytes);
  const [header, ...events] = capture.text.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(Object.keys(header), ["version", "term"]);
  assert.equal(header.version, 3);
  assert.ok(header.term.cols > 0 && header.term.rows > 0);
  const exit = events.pop();
  assert.deepEqual(exit.slice(1), ["x", "0"]);
  assert.ok(events.length > 1);
  for (const event of events) assert.deepEqual(event.slice(1), ["o", ""]);
  const totalMs = 1000 * [...events, exit].reduce((total, [delta]) => {
    assert.ok(Number.isFinite(delta) && delta >= 0);
    return total + delta;
  }, 0);
  assert.ok(Math.abs(totalMs - JSON.parse(entries[0].summary).durationMs) < 5);
  assertPrivate(entries, ["PRIVATE_OUTPUT"]);
});

test("terminal distinguishes signal exits and preserves the real spawn error", async () => {
  const { entries, sink } = collector();
  const result = await captureTerminal({
    sink, command: process.execPath, output: "ignore", args: ["-e", 'process.kill(process.pid, "SIGTERM")'],
  });
  assert.deepEqual(result, { code: null, signal: "SIGTERM" });
  summary(entries[0], { surface: "cli", ...result });

  const command = "PRIVATE_EVIDENCE_NONEXISTENT_EXECUTABLE";
  await assert.rejects(captureTerminal({ sink, command, env: { PATH: "" }, output: "ignore" }),
    { code: "ENOENT", path: command });
  assert.equal(entries[1].type, "anomaly");
  summary(entries[1], { surface: "cli", outcome: "error" });
  assertPrivate(entries, [command]);
});

async function loopback(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("HTTP runs a loopback request and records only route, verb, status, duration and numeric sizes", async (t) => {
  const { entries, samples, sink } = collector();
  const responseText = "PRIVATE_RESPONSE";
  const requestText = "PRIVATE_BODY";
  const origin = await loopback(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), requestText);
    assert.equal(request.url, "/orders/PRIVATE_ID?token=PRIVATE_QUERY");
    assert.equal(request.headers.cookie, "session=PRIVATE_COOKIE");
    assert.equal(request.headers.authorization, "Bearer PRIVATE_AUTH");
    response.writeHead(422, {
      "Content-Length": Buffer.byteLength(responseText), "Set-Cookie": "session=PRIVATE_SET_COOKIE",
      "X-Private": "PRIVATE_HEADER_VALUE",
    });
    response.end(responseText);
  });
  const request = new Request(`${origin}/orders/PRIVATE_ID?token=PRIVATE_QUERY`, {
    method: "POST", body: requestText, headers: { cookie: "session=PRIVATE_COOKIE", authorization: "Bearer PRIVATE_AUTH" },
  });
  const response = await captureHttp({
    sink, stepNo: 3, routeTemplate: "/orders/{id}", input: request, requestBytes: Buffer.byteLength(requestText),
  });
  assert.equal(response.status, 422);
  assert.equal(response.bodyUsed, false);
  assert.equal(await response.text(), responseText);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].stepNo, 3);
  assert.equal(entries[0].capture, undefined);
  summary(entries[0], { surface: "http", routeTemplate: "/orders/{id}", method: "POST", status: 422,
    requestBytes: Buffer.byteLength(requestText), responseBytes: Buffer.byteLength(responseText) });
  assert.deepEqual(samples.map(({ unit, stepNo, value }) => [unit, stepNo, value]),
    [["http_ms", 3, JSON.parse(entries[0].summary).durationMs]]);
  assertPrivate(entries, [origin, "PRIVATE_ID", "PRIVATE_QUERY", "PRIVATE_COOKIE", "PRIVATE_AUTH",
    "PRIVATE_SET_COOKIE", "PRIVATE_HEADER_VALUE", requestText, responseText]);
});

test("HTTP leaves streamed size unknown and preserves transport and abort errors", async (t) => {
  const { entries, sink } = collector();
  const origin = await loopback(t, (request, response) => {
    if (request.url === "/drop") {
      request.socket.destroy();
      return;
    }
    response.write("one");
    response.end("two");
  });
  const response = await captureHttp({ sink, routeTemplate: "/stream", input: `${origin}/stream` });
  assert.equal(await response.text(), "onetwo");
  summary(entries[0], { surface: "http", routeTemplate: "/stream", method: "GET", status: 200,
    requestBytes: null, responseBytes: null });

  const drop = { sink, routeTemplate: "/drop", input: `${origin}/drop`, init: { method: "POST" } };
  await assert.rejects(captureHttp(drop), (error) => error.cause?.code === "UND_ERR_SOCKET");
  assert.equal(entries[1].type, "anomaly");
  summary(entries[1], { surface: "http", routeTemplate: "/drop", method: "POST", status: null,
    requestBytes: null, responseBytes: null });
  const abort = new Error("PRIVATE_ABORT");
  await assert.rejects(captureHttp({ ...drop, init: { signal: AbortSignal.abort(abort) } }), (error) => error === abort);
  await assert.rejects(captureHttp({ ...drop, routeTemplate: "/drop?token=PRIVATE_QUERY" }), /static HTTP route template/);
  assert.equal(entries.length, 3);
  assertPrivate(entries, ["PRIVATE_ABORT", "PRIVATE_QUERY", origin]);
});

test("database snapshots explicit SQLite keys deterministically across updates, inserts and deletes", async (t) => {
  const { entries, samples, sink } = collector();
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, value ANY, payload BLOB) STRICT");
  const insert = db.prepare("INSERT INTO items VALUES (?, ?, ?)");
  const oldNumber = 9007199254740993n;
  insert.run("same", "PRIVATE_UNCHANGED", Buffer.from("PRIVATE_BLOB"));
  insert.run("change", oldNumber, null);
  insert.run("delete", "PRIVATE_DELETE", null);
  const initial = db.prepare("SELECT id, value, payload FROM items WHERE id=?");
  const reordered = db.prepare("SELECT payload, value, id FROM items WHERE id=?");
  initial.setReadBigInts(true);
  reordered.setReadBigInts(true);
  let changed = false;
  const keys = ["same", "change", "insert", "delete", "missing"];
  const readKeys = [];
  const result = await captureDatabase({
    sink, stepNo: 4, keys,
    readRow(key) {
      readKeys.push(key);
      return (changed ? reordered : initial).get(key);
    },
  }, async () => {
    db.prepare("UPDATE items SET value=? WHERE id=?").run(String(oldNumber), "change");
    insert.run("insert", "PRIVATE_INSERT", null);
    db.prepare("DELETE FROM items WHERE id=?").run("delete");
    changed = true;
    return 17;
  });
  assert.equal(result, 17);
  assert.deepEqual(readKeys, [...keys, ...keys]);
  const hashes = entries.map((item) => {
    assert.equal(item.type, "state_delta");
    assert.equal(item.stepNo, 4);
    const parsed = JSON.parse(item.summary);
    const { key, beforeHash, afterHash } = parsed;
    summary(item, { surface: "database", key, beforeHash, afterHash, outcome: "ok" });
    for (const hash of [beforeHash, afterHash]) if (hash !== null) assert.match(hash, /^[a-f0-9]{64}$/);
    return parsed;
  });
  assert.deepEqual(hashes.map(({ key }) => key), keys);
  assert.deepEqual(samples.map(({ unit, stepNo, value }) => [unit, stepNo, value]),
    [["database_ms", 4, hashes[0].durationMs]]);
  const [same, update, added, deleted, missing] = hashes;
  assert.equal(same.beforeHash, same.afterHash);
  assert.notEqual(update.beforeHash, update.afterHash);
  assert.deepEqual([added.beforeHash, deleted.afterHash, missing.beforeHash, missing.afterHash], [null, null, null, null]);
  assert.ok(added.afterHash && deleted.beforeHash && same.beforeHash && update.beforeHash && update.afterHash);
  assertPrivate(entries, ["PRIVATE_UNCHANGED", "PRIVATE_BLOB", "PRIVATE_DELETE", "PRIVATE_INSERT", String(oldNumber)]);
});

test("database preserves operation and snapshot errors without storing their messages", async (t) => {
  const { entries, sink } = collector();
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO items VALUES ('row', 'PRIVATE_ROW')");
  const select = db.prepare("SELECT value FROM items WHERE id=?");
  const options = { sink, keys: ["row"], readRow: (key) => select.get(key) };
  const operation = () => db.prepare("INSERT INTO items VALUES (?, ?)").run("row", "PRIVATE_SQL_VALUE");
  await assert.rejects(captureDatabase(options, operation), /UNIQUE constraint failed/);
  const failure = JSON.parse(entries[0].summary);
  assert.equal(failure.outcome, "error");
  assert.ok(failure.beforeHash && failure.beforeHash === failure.afterHash);
  assertPrivate(entries, ["UNIQUE constraint failed", "PRIVATE_ROW", "PRIVATE_SQL_VALUE"]);

  const operationError = new Error("PRIVATE_OPERATION_ERROR");
  const readError = new Error("PRIVATE_SNAPSHOT_ERROR");
  let after = false;
  const failAfter = { ...options, readRow: (key) => {
    if (after) throw readError;
    return select.get(key);
  } };
  await assert.rejects(captureDatabase(failAfter, () => { after = true; throw operationError; }),
    (error) => error === operationError);
  after = false;
  await assert.rejects(captureDatabase(failAfter, () => { after = true; }), (error) => error === readError);
  assert.deepEqual(entries.slice(1).map((item) => JSON.parse(item.summary)), [
    { surface: "database", phase: "after", outcome: "error" },
    { surface: "database", phase: "after", outcome: "error" },
  ]);
  assertPrivate(entries, [operationError.message, readError.message]);
});
