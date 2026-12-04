import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { dirname, join } from "node:path";
import { sha256 } from "./model.js";

export function deviceKey(file = process.env.EVIDENCE_KEY_FILE ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "agent-evidence", "device.pem")) {
  let pem: Buffer;
  try {
    pem = readFileSync(file);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}`;
    const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    try {
      writeFileSync(temp, key, { mode: 0o600, flag: "wx", flush: true });
      try { linkSync(temp, file); } catch (race) {
        if (!(race instanceof Error && "code" in race && race.code === "EEXIST")) throw race;
      }
    } finally { rmSync(temp, { force: true }); }
    pem = readFileSync(file);
  }
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 device key");
  const publicKey = createPublicKey(privateKey);
  const publicPem = publicKey.export({ type: "spki", format: "pem" });
  return { id: sha256(publicPem), label: hostname(), publicPem, privateKey };
}
