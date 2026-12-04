import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { digest, sha256 } from "./model.js";

export function blobPath(directory: string, hash: string) {
  return join(directory, "blobs", "sha256", digest.parse(hash).slice(0, 2), hash);
}

export function readBlob(directory: string, hash: string): Buffer {
  const bytes = readFileSync(blobPath(directory, hash));
  if (sha256(bytes) !== hash) throw new Error(`Blob is corrupt: ${hash}`);
  return bytes;
}

export function putBlob(directory: string, hash: string, data: Uint8Array) {
  const file = blobPath(directory, hash);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}`;
  try {
    writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
    try { linkSync(temp, file); } catch (race) {
      if (!(race instanceof Error && "code" in race && race.code === "EEXIST")) throw race;
      readBlob(directory, hash);
    }
  } finally { rmSync(temp, { force: true }); }
}
