import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "./model.js";
import type { HubStore, Scope } from "./sync-protocol.js";

type UploadFile =
  | { kind: "new" }
  | { kind: "partial"; path: string; offset: number; length: number }
  | { kind: "complete"; path: string; length: number };

export type UploadState =
  | { complete: false; offset: number; length?: number }
  | { complete: true; offset: number; length: number };

function uploadState(file: UploadFile): UploadState {
  switch (file.kind) {
    case "new": return { complete: false, offset: 0 };
    case "partial": return { complete: false, offset: file.offset, length: file.length };
    case "complete": return { complete: true, offset: file.length, length: file.length };
  }
}

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function findUpload(directory: string): Promise<UploadFile> {
  const files = await readdir(directory).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  if (files.length === 0) return { kind: "new" };
  if (files.length !== 1) throw new Error("Invalid private upload directory");

  const name = files[0];
  const path = join(directory, name);
  const { size } = await stat(path);
  if (name === "complete") return { kind: "complete", path, length: size };
  const match = /^(0|[1-9][0-9]*)\.part$/u.exec(name);
  if (!match) throw new Error("Invalid partial upload filename");
  const length = Number(match[1]);
  if (!Number.isSafeInteger(length) || size > length) throw new Error("Invalid partial upload size");
  return { kind: "partial", path, offset: size, length };
}

async function writeChunk(path: string, offset: number, bytes: Buffer, isNew: boolean) {
  const handle = await open(path, isNew ? "wx" : "r+", 0o600);
  try {
    let written = 0;
    while (written < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, offset + written);
      if (bytesWritten === 0) throw new Error("Incomplete upload write");
      written += bytesWritten;
    }
    await handle.sync();
  } catch (error) {
    await handle.truncate(offset);
    throw error;
  } finally {
    await handle.close();
  }
}

async function matchesDigest(path: string, digest: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex") === digest;
}

async function syncDirectories(directory: string, root: string) {
  for (let path = directory; ; path = dirname(path)) {
    const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (path === root) return;
  }
}

export async function openHubFolder(directory: string, store: HubStore) {
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("Hub directory must be an owner-only directory");
  }

  const uploads = new Map<string, Promise<unknown>>();
  const objectDirectory = (scope: Scope, digest: string) =>
    join(root, "objects", sha256(JSON.stringify([scope.organization, scope.project])), digest.slice(0, 2), digest);

  async function serialize<T>(path: string, work: () => Promise<T>) {
    const previous = uploads.get(path);
    const next = previous ? previous.then(work, work) : work();
    uploads.set(path, next);
    try {
      return await next;
    } finally {
      if (uploads.get(path) === next) uploads.delete(path);
    }
  }

  async function registerComplete(scope: Scope, folder: string, digest: string, bytes: number) {
    const object = { digest, bytes };
    if ((await store.missing(scope, [object])).length === 0) return;
    await syncDirectories(folder, root);
    await store.registerObject(scope, object);
  }

  async function finalize(scope: Scope, digest: string, folder: string, file: Extract<UploadFile, { kind: "partial" }>) {
    if (!(await matchesDigest(file.path, digest))) {
      await unlink(file.path);
      return false;
    }
    await rename(file.path, join(folder, "complete"));
    await registerComplete(scope, folder, digest, file.length);
    return true;
  }

  return {
    head(scope: Scope, digest: string) {
      const folder = objectDirectory(scope, digest);
      return serialize(folder, async (): Promise<UploadState> => {
        const file = await findUpload(folder);
        // A process can stop between the last chunk, the rename, and registration.
        if (file.kind === "complete") await registerComplete(scope, folder, digest, file.length);
        if (file.kind === "partial" && file.offset === file.length) {
          return await finalize(scope, digest, folder, file)
            ? { complete: true, offset: file.length, length: file.length }
            : { complete: false, offset: 0 };
        }
        return uploadState(file);
      });
    },
    put(scope: Scope, digest: string, offset: number, length: number, bytes: Buffer) {
      const folder = objectDirectory(scope, digest);
      return serialize(folder, async () => {
        const file = await findUpload(folder);
        const state = uploadState(file);
        if (state.length !== undefined && state.length !== length) return { status: 409, state };
        if (file.kind === "complete") {
          await registerComplete(scope, folder, digest, file.length);
          return { status: 204, state };
        }
        if (offset !== state.offset) return { status: 409, state };
        if (bytes.length > length - offset || (bytes.length === 0 && offset < length)) {
          return { status: 416, state };
        }
        if (file.kind === "new") await mkdir(folder, { recursive: true, mode: 0o700 });
        const path = join(folder, `${length}.part`);
        await writeChunk(path, offset, bytes, file.kind === "new");
        const next = { kind: "partial", path, offset: offset + bytes.length, length } satisfies UploadFile;
        if (next.offset < length) {
          if (file.kind === "new") await syncDirectories(folder, root);
          return { status: 204, state: uploadState(next) };
        }
        if (!(await finalize(scope, digest, folder, next))) {
          return { status: 422, state: uploadState({ kind: "new" }) };
        }
        return { status: 204, state: { complete: true, offset: length, length } };
      });
    },
    async read(scope: Scope, digest: string) {
      const path = join(objectDirectory(scope, digest), "complete");
      return await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
    },
  };
}
