import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../dist/model.js";

const scope = { organization: "org", project: "project" };
const alpha = "app#alpha";
const beta = "app#beta";
const gamma = "app#gamma";
const object = { digest: sha256("events"), bytes: 6 };
const events = { ...object, kind: "events", contentType: "application/json" };

function proof(feature, version = "first") {
  return {
    feature, proof: `${version}-${feature.split("#")[1]}`, recipeDigest: sha256("recipe"), commit: "a".repeat(40),
    dirty: false, instance: "fixture", run: version, runState: "sealed", eventsLost: 0, verdict: "verified-live",
    prerequisite: null, passed: 1, steps: 1, slowestFrameMs: null, frameBudgetMs: 50, errorCount: 0,
    labels: [{ step: 1, label: "Check", surface: "cli", result: "pass", fromMs: 0, toMs: 10 }], moments: [],
  };
}

function bundle(name, proofs = [], attachments = []) {
  return { version: 1, bundleId: sha256(name), proofs, attachments };
}

function note(noteId, value) {
  return { noteId, target: { kind: "feature", id: alpha }, change: { field: "triage", value } };
}

function frame(name, feature) {
  return { digest: sha256(name), bytes: 10, kind: "frame", contentType: "image/png", feature, atMs: 10, step: 1 };
}

// Each case gets a fresh store. The async factory can register its own cleanup on t.
export function registerHubStoreContract(name, createStore) {
  test(`${name}: duplicate bundle returns the original receipt and log entry`, async (t) => {
    const store = await createStore(t);
    const publication = bundle("first", [proof(alpha)]);
    const [receipt, repeat] = await Promise.all([store.commit(scope, publication), store.commit(scope, publication)]);
    assert.deepEqual(repeat, receipt);
    assert.equal(receipt.position, 1);
    assert.equal(receipt.id, publication.bundleId);
    assert.equal(receipt.kind, "bundle");
    assert.equal(await store.currentPosition(scope), 1);
    assert.deepEqual(await store.pull(scope, { after: 0, limit: 50 }), {
      entries: [{ kind: "bundle", receipt, publication }], cursor: 1, head: 1,
    });
  });

  test(`${name}: failed commits leave no cursor gap or readable references`, async (t) => {
    const store = await createStore(t);
    const missing = frame("missing", alpha);
    const first = await store.commit(scope, bundle("prior"));
    await store.registerObject(scope, object);
    const publication = bundle("requires-objects", [proof(alpha)], [events, missing]);
    await assert.rejects(store.commit(scope, publication), { status: 409 });
    assert.equal(await store.canReadObject(scope, object.digest), false);
    assert.equal(await store.currentPosition(scope), first.position);
    assert.deepEqual(await store.snapshot(scope, { limit: 10 }), { entries: [], cursor: 1, next: null });

    await store.registerObject(scope, { digest: missing.digest, bytes: missing.bytes });
    const accepted = await store.commit(scope, publication);
    assert.equal(accepted.position, 2);
    assert.equal(await store.canReadObject(scope, object.digest), true);
    assert.equal(await store.canReadObject(scope, missing.digest), true);
  });

  test(`${name}: concurrent commits produce contiguous cursors and resolving log pages`, async (t) => {
    const store = await createStore(t);
    const publications = Array.from({ length: 13 }, (_, n) => bundle(`parallel-${n}`));
    const receipts = await Promise.all(publications.map((publication) => store.commit(scope, publication)));
    const positions = Array.from({ length: publications.length }, (_, n) => n + 1);
    assert.deepEqual(receipts.map(({ position }) => position).sort((a, b) => a - b), positions);
    let after = 0;
    const entries = [];
    for (const size of [5, 5, 3]) {
      const page = await store.pull(scope, { after, limit: 5 });
      assert.equal(page.head, publications.length);
      assert.equal(page.cursor, after + size);
      assert.equal(page.entries.length, size);
      entries.push(...page.entries);
      after = page.cursor;
    }
    assert.deepEqual(entries.map(({ receipt }) => receipt.position), positions);
    assert.deepEqual(entries.map(({ receipt }) => receipt.id).sort(), publications.map(({ bundleId }) => bundleId).sort());
    assert.deepEqual(await store.pull(scope, { after, limit: 5 }), { entries: [], cursor: after, head: after });
  });

  test(`${name}: snapshots page through the latest proof and its attachment metadata at a pinned cursor`, async (t) => {
    const store = await createStore(t);
    const alphaFrame = frame("alpha-frame", alpha);
    const betaFrame = frame("beta-frame", beta);
    const sharedFrame = frame("shared-frame", null);
    const first = bundle("first", [proof(beta), proof(alpha)], [events, alphaFrame, betaFrame, sharedFrame]);
    for (const { digest, bytes } of first.attachments) await store.registerObject(scope, { digest, bytes });
    const receipt = await store.commit(scope, first);
    const page = await store.snapshot(scope, { limit: 1 });
    assert.deepEqual(page, {
      entries: [{ proof: first.proofs[1], receipt, attachments: [events, alphaFrame, sharedFrame] }],
      cursor: 1, next: alpha,
    });

    const second = bundle("second", [proof(gamma, "second"), proof(beta, "second")]);
    const updated = await store.commit(scope, second);
    assert.deepEqual(await store.snapshot(scope, { at: page.cursor, after: page.next, limit: 1 }), {
      entries: [{ proof: first.proofs[0], receipt, attachments: [events, betaFrame, sharedFrame] }],
      cursor: 1, next: null,
    });
    assert.deepEqual(await store.snapshot(scope, { limit: 10 }), {
      entries: [
        page.entries[0],
        { proof: second.proofs[1], receipt: updated, attachments: [] },
        { proof: second.proofs[0], receipt: updated, attachments: [] },
      ],
      cursor: 2, next: null,
    });
    assert.deepEqual(await store.snapshot(scope, { at: 0, limit: 5 }), { entries: [], cursor: 0, next: null });
  });

  test(`${name}: note receipts and field updates follow hub acceptance order`, async (t) => {
    const store = await createStore(t);
    const first = note("z-first", "open");
    const second = note("a-second", "closed");
    const firstReceipt = await store.appendNote(scope, first);
    const publication = bundle("middle");
    const bundleReceipt = await store.commit(scope, publication);
    const secondReceipt = await store.appendNote(scope, second);
    assert.deepEqual([firstReceipt.position, bundleReceipt.position, secondReceipt.position], [1, 2, 3]);
    assert.ok(Number.isFinite(Date.parse(firstReceipt.acceptedAt)));
    assert.ok(Number.isFinite(Date.parse(secondReceipt.acceptedAt)));
    const reordered = { change: second.change, target: { id: alpha, kind: "feature" }, noteId: second.noteId };
    assert.deepEqual(await store.appendNote(scope, reordered), secondReceipt);
    await assert.rejects(store.appendNote(scope, note(second.noteId, "reopened")), { status: 409 });
    await assert.rejects(store.appendNote(scope, { ...second, target: { kind: "feature", id: beta } }), { status: 409 });
    assert.deepEqual(await store.pull(scope, { after: 0, limit: 10 }), {
      entries: [
        { kind: "note", receipt: firstReceipt, note: first },
        { kind: "bundle", receipt: bundleReceipt, publication },
        { kind: "note", receipt: secondReceipt, note: second },
      ],
      cursor: 3, head: 3,
    });
  });

  test(`${name}: both scope columns isolate log, snapshot, receipts and object references`, async (t) => {
    const store = await createStore(t);
    const siblingProject = { ...scope, project: "sibling" };
    const siblingOrg = { ...scope, organization: "other" };
    const publication = bundle("scoped", [proof(alpha)], [events]);
    await store.registerObject(scope, object);
    await store.commit(scope, publication);
    await store.appendNote(scope, note("repeat-id", "original"));
    assert.equal(await store.currentPosition(scope), 2);

    for (const sibling of [siblingProject, siblingOrg]) {
      assert.equal(await store.currentPosition(sibling), 0);
      assert.deepEqual(await store.pull(sibling, { after: 0, limit: 5 }), { entries: [], cursor: 0, head: 0 });
      assert.deepEqual(await store.snapshot(sibling, { limit: 5 }), { entries: [], cursor: 0, next: null });
      assert.deepEqual(await store.missing(sibling, [object]), [object]);
      assert.equal(await store.canReadObject(sibling, object.digest), false);
      await assert.rejects(store.commit(sibling, publication), { status: 409 });
      await store.registerObject(sibling, object);
      assert.equal(await store.canReadObject(sibling, object.digest), false);
      assert.deepEqual(await store.missing(sibling, [object]), []);
      assert.equal((await store.appendNote(sibling, note("repeat-id", "independent"))).position, 1);
      const ownProof = proof(alpha, "independent");
      const ownPublication = { ...publication, proofs: [ownProof] };
      const receipt = await store.commit(sibling, ownPublication);
      assert.equal(receipt.position, 2);
      assert.equal(await store.canReadObject(sibling, object.digest), true);
      assert.deepEqual((await store.snapshot(sibling, { limit: 5 })).entries, [
        { proof: ownProof, receipt, attachments: [events] },
      ]);
    }
    assert.deepEqual((await store.snapshot(scope, { limit: 5 })).entries.map((entry) => entry.proof), publication.proofs);
    assert.equal((await store.pull(scope, { after: 1, limit: 5 })).entries[0].note.change.value, "original");
  });

  test(`${name}: object registration is idempotent and length-bound`, async (t) => {
    const store = await createStore(t);
    const wrongLength = { ...object, bytes: object.bytes + 1 };
    assert.deepEqual(await store.missing(scope, [object]), [object]);
    assert.equal(await store.canReadObject(scope, object.digest), false);
    await store.registerObject(scope, object);
    await store.registerObject(scope, object);
    assert.deepEqual(await store.missing(scope, [object, wrongLength]), [wrongLength]);
    await assert.rejects(store.registerObject(scope, wrongLength), { status: 409 });
    await assert.rejects(store.commit(scope, bundle("wrong-length", [], [{ ...events, bytes: wrongLength.bytes }])), { status: 409 });
    assert.equal(await store.canReadObject(scope, object.digest), false);
    const receipt = await store.commit(scope, bundle("right-length", [], [events, events]));
    assert.equal(receipt.position, 1);
    assert.equal(await store.canReadObject(scope, object.digest), true);
  });

  test(`${name}: invalid and future cursors are rejected against the requested scope`, async (t) => {
    const store = await createStore(t);
    await store.commit(scope, bundle("head"));
    for (const invalid of [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(store.pull(scope, { after: invalid, limit: 1 }), { status: 400 });
      await assert.rejects(store.snapshot(scope, { at: invalid, limit: 1 }), { status: 400 });
    }
    await assert.rejects(store.pull(scope, { after: 2, limit: 1 }), { status: 416 });
    await assert.rejects(store.snapshot(scope, { at: 2, limit: 1 }), { status: 416 });
    const sibling = { ...scope, project: "empty" };
    await assert.rejects(store.pull(sibling, { after: 1, limit: 1 }), { status: 416 });
    await assert.rejects(store.snapshot(sibling, { at: 1, limit: 1 }), { status: 416 });
    await assert.rejects(store.pull(scope, { after: 0, limit: 0 }), { status: 400 });
    await assert.rejects(store.snapshot(scope, { limit: 101 }), { status: 400 });
    await assert.rejects(store.snapshot(scope, { after: "invalid feature", limit: 1 }), { status: 400 });
  });
}
