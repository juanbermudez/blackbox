import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { sha256 } from "../dist/model.js";
import { SqliteHubStore } from "../dist/sync-sqlite.js";
import { registerHubStoreContract } from "./sync-store-contract.mjs";

registerHubStoreContract("SQLite", async (t) => {
  const store = new SqliteHubStore(":memory:");
  t.after(() => store.close());
  return store;
});

const scope = { organization: "org", project: "project" };
const object = (name, bytes) => ({ digest: sha256(name), bytes });
const attachment = (ref) => ({ ...ref, kind: "events", contentType: "application/json" });
const bundle = (name, attachments) => ({ version: 1, bundleId: sha256(name), proofs: [], attachments });

function diskDirectory(t) {
  const base = mkdtempSync(join(tmpdir(), "evidence-hub-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return join(base, "hub");
}

test("SQLite persists the log, registrations and stable receipts in a private WAL directory", async (t) => {
  const directory = diskDirectory(t);
  const publication = bundle("durable", [attachment(object("first", 1))]);
  const proof = {
    feature: "app#alpha", proof: "durable-proof", recipeDigest: sha256("recipe"), commit: "a".repeat(40),
    dirty: false, instance: "fixture", run: "durable-run", runState: "sealed", eventsLost: 0, verdict: "source-only",
    prerequisite: null, passed: 0, steps: 0, slowestFrameMs: null, frameBudgetMs: 50, errorCount: 0, labels: [], moments: [],
  };
  publication.proofs.push(proof);
  const staged = object("staged", 2);
  const note = {
    noteId: "durable-note",
    target: { kind: "feature", id: "app#alpha" },
    change: { field: "pin", value: true },
  };

  const initial = new SqliteHubStore(directory);
  let first;
  let second;
  try {
    assert.equal(statSync(directory).mode & 0o077, 0);
    const reader = new DatabaseSync(join(directory, "hub.sqlite"), { readOnly: true });
    try {
      assert.equal(reader.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    } finally {
      reader.close();
    }
    const [{ digest, bytes }] = publication.attachments;
    await initial.registerObject(scope, { digest, bytes });
    await initial.registerObject(scope, staged);
    first = await initial.commit(scope, publication);
    second = await initial.appendNote(scope, note);
  } finally {
    initial.close();
  }

  const reopened = new SqliteHubStore(directory);
  try {
    assert.deepEqual(await reopened.commit(scope, publication), first);
    assert.deepEqual(await reopened.appendNote(scope, note), second);
    assert.deepEqual(await reopened.pull(scope, { after: 0, limit: 2 }), {
      entries: [
        { kind: "bundle", receipt: first, publication },
        { kind: "note", receipt: second, note },
      ],
      cursor: 2, head: 2,
    });
    assert.deepEqual(await reopened.snapshot(scope, { limit: 1 }), {
      entries: [{ proof, receipt: first, attachments: publication.attachments }], cursor: 2, next: null,
    });
    assert.equal(await reopened.canReadObject(scope, publication.attachments[0].digest), true);
    assert.deepEqual(await reopened.missing(scope, [staged]), []);
    assert.equal(await reopened.canReadObject(scope, staged.digest), false);
    assert.equal((await reopened.commit(scope, bundle("staged", [attachment(staged)]))).position, 3);
  } finally {
    reopened.close();
  }
});

test("SQLite rolls back a position and earlier references on a write failure during commit", async (t) => {
  const directory = diskDirectory(t);
  const store = new SqliteHubStore(directory);
  const admin = new DatabaseSync(join(directory, "hub.sqlite"));
  try {
    const first = object("first", 1);
    const second = object("second", 2);
    await store.registerObject(scope, first);
    await store.registerObject(scope, second);
    const pending = bundle("pending", [attachment(first), attachment(second)]);
    admin.exec(`
      CREATE TRIGGER reject_reference BEFORE UPDATE OF first_reference ON hub_object
        WHEN NEW.bytes=2 BEGIN SELECT RAISE(ABORT, 'fixture failure'); END
    `);
    await assert.rejects(store.commit(scope, pending), /fixture failure/u);
    assert.equal(await store.currentPosition(scope), 0);
    assert.equal(await store.canReadObject(scope, first.digest), false);
    assert.equal(await store.canReadObject(scope, second.digest), false);
    admin.exec("DROP TRIGGER reject_reference");
    assert.equal((await store.commit(scope, pending)).position, 1);
    assert.equal(await store.canReadObject(scope, first.digest), true);
    assert.equal(await store.canReadObject(scope, second.digest), true);
  } finally {
    admin.close();
    store.close();
  }
});
