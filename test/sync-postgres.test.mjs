import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { sha256 } from "../dist/model.js";
import { migratePostgres, PostgresHubStore } from "../dist/sync-postgres.js";
import { registerHubStoreContract } from "./sync-store-contract.mjs";

const modulePath = process.env.EVIDENCE_TEST_PG_MODULE;
const host = process.env.EVIDENCE_TEST_PG_SOCKET;
const port = Number(process.env.EVIDENCE_TEST_PG_PORT ?? 55437);
const scope = { organization: "org", project: "project" };

function proof(feature, verdictId) {
  return {
    feature, proof: verdictId, recipeDigest: sha256("recipe"), commit: "a".repeat(40),
    dirty: false, instance: "fixture", run: verdictId, runState: "sealed", eventsLost: 0,
    verdict: "verified-live", prerequisite: null, passed: 1, steps: 1, slowestFrameMs: null,
    frameBudgetMs: 50, errorCount: 0,
    labels: [{ step: 1, label: "Check\u0000\ud800", surface: "cli", result: "pass", fromMs: 0, toMs: 1 }],
    moments: [],
  };
}

function bundle(name, proofs, attachments = []) {
  return { version: 1, bundleId: sha256(name), proofs, attachments };
}

if (modulePath === undefined && host === undefined) {
  test("Postgres hub store", { skip: "Set EVIDENCE_TEST_PG_MODULE and EVIDENCE_TEST_PG_SOCKET for the private local cluster" }, () => {});
} else {
  assert.ok(modulePath && isAbsolute(modulePath), "Expected an absolute path to the cached pg entry point");
  assert.ok(host && isAbsolute(host), "Expected a private Unix socket directory");
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65_535, "Expected a local Postgres socket port");
  const directory = statSync(host);
  assert.ok(directory.isDirectory() && directory.uid === process.getuid() && (directory.mode & 0o077) === 0,
    "Expected an owner-only socket directory");
  const socket = statSync(join(host, `.s.PGSQL.${port}`));
  assert.ok(socket.isSocket() && socket.uid === directory.uid && (socket.mode & 0o077) === 0,
    "Expected an owner-only Postgres socket");
  const { default: { Pool } } = await import(pathToFileURL(modulePath).href);
  const options = {
    host, port, user: "evidence_test", password: "", ssl: false, max: 5, connectionTimeoutMillis: 5_000,
  };

  async function createDatabase(t) {
    const admin = new Pool({ ...options, database: "postgres", max: 1 });
    const database = `evidence_${randomUUID().replaceAll("-", "")}`;
    let created = false;
    let pool;
    t.after(async () => {
      try {
        await pool?.end();
        if (created) await admin.query(`DROP DATABASE "${database}"`);
      } finally {
        await admin.end();
      }
    });
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    pool = new Pool({ ...options, database });
    await migratePostgres(pool);
    return { pool, database };
  }

  // Deliberately share a pool here so the unchanged contract exercises both SQL scope columns.
  registerHubStoreContract("Postgres", async (t) => {
    const { pool } = await createDatabase(t);
    return new PostgresHubStore({ poolFor: async () => pool });
  });

  test("Postgres looks up exact proofs and bundles through per-organization databases", async (t) => {
    const [{ pool, database }, { pool: otherPool, database: otherDatabase }] = await Promise.all([
      createDatabase(t), createDatabase(t),
    ]);
    assert.notEqual(database, otherDatabase);
    const other = { organization: "Org", project: scope.project };
    const sibling = { ...scope, project: "sibling" };
    const pools = new Map([[scope.organization, pool], [other.organization, otherPool]]);
    const store = new PostgresHubStore({ poolFor: async (organization) => {
      const resolved = pools.get(organization);
      if (!resolved) throw new Error("No pool for exact organization");
      return resolved;
    } });
    await migratePostgres(pool);

    const feature = "app#alpha";
    const first = proof(feature, "first");
    const latest = proof(feature, "latest");
    const frame = (name, feature) => ({
      digest: sha256(name), bytes: 1, kind: "frame", contentType: "image/png", feature, atMs: 1, step: 1,
    });
    const visible = frame("alpha", feature);
    const hidden = frame("beta", "app#beta");
    await Promise.all([visible, hidden].map(({ digest, bytes }) => store.registerObject(scope, { digest, bytes })));
    const publication = bundle("first", [first], [visible, hidden]);
    const receipt = await store.commit(scope, publication);
    const latestReceipt = await store.commit(scope, bundle("latest", [latest]));
    assert.deepEqual(await store.readProof(scope, feature), { proof: latest, receipt: latestReceipt, attachments: [] });
    assert.deepEqual(await store.readProof(scope, first.proof), { proof: first, receipt, attachments: [visible] });
    assert.deepEqual(await store.readBundle(scope, publication.bundleId), { kind: "bundle", receipt, publication });
    assert.equal(await store.readProof(scope, "fir"), null);
    assert.equal(await store.readProof(scope, "app#alp"), null);
    assert.equal(await store.readBundle(scope, sha256("unknown")), null);
    for (const outside of [sibling, other]) {
      assert.equal(await store.readProof(outside, first.proof), null);
      assert.equal(await store.readProof(outside, feature), null);
      assert.equal(await store.readBundle(outside, publication.bundleId), null);
    }
    await assert.rejects(store.readProof({ ...scope, organization: "ORG" }, feature), /No pool for exact organization/u);

    const otherProof = proof(feature, "other");
    assert.equal((await store.commit(other, bundle("other", [otherProof]))).position, 1);
    assert.equal((await store.readProof(other, feature)).proof.proof, otherProof.proof);
    const storedScope = async (pool) => (await pool.query("SELECT DISTINCT organization FROM hub_log")).rows;
    assert.deepEqual(await storedScope(pool), [{ organization: scope.organization }]);
    assert.deepEqual(await storedScope(otherPool), [{ organization: other.organization }]);
  });

  test("Postgres rolls back the log and proof after a failed object reference write", async (t) => {
    const { pool } = await createDatabase(t);
    const store = new PostgresHubStore({ poolFor: async () => pool });
    const object = { digest: sha256("events"), bytes: 6 };
    const verdict = proof("app#alpha", "rollback");
    const publication = bundle("rollback", [verdict], [{ ...object, kind: "events", contentType: "application/json" }]);
    await store.registerObject(scope, object);
    await pool.query("ALTER TABLE hub_object ADD CONSTRAINT reject_reference CHECK (first_reference IS NULL)");
    await assert.rejects(store.commit(scope, publication), { code: "23514", constraint: "reject_reference" });
    assert.equal(await store.currentPosition(scope), 0);
    assert.equal(await store.readProof(scope, verdict.proof), null);
    assert.equal(await store.readBundle(scope, publication.bundleId), null);
    assert.equal(await store.canReadObject(scope, object.digest), false);
    await pool.query("ALTER TABLE hub_object DROP CONSTRAINT reject_reference");
    assert.equal((await store.commit(scope, publication)).position, 1);
    assert.equal(await store.canReadObject(scope, object.digest), true);
  });
}
