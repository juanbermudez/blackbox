import { execFileSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const plugins = join(repo, "plugins");
const floor = 6 * 1024 ** 3;

function checkSpace(path) {
  const { bavail, bsize } = statfsSync(path);
  if (bavail * bsize < floor) throw new Error("Packaging requires at least 6 GiB of free space.");
}

function copyRuntimeDependencies(destination, declared) {
  const installedRoot = realpathSync(join(repo, "node_modules")) + sep;
  const placed = new Map();
  const pending = [];
  const search = (directory, name) => (createRequire(join(directory, "package.json")).resolve.paths(name) ?? [])
    .map((path) => join(path, name));

  function place(requester, target, name, optional = false, requiredVersion) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9_-][a-z0-9._-]*$/iu.test(name)) throw new Error(`Invalid runtime package: ${name}`);
    const installed = search(requester, name).find((path) => existsSync(join(path, "package.json")));
    if (!installed) {
      if (optional) return;
      throw new Error(`Missing installed runtime package: ${name}`);
    }
    const source = realpathSync(installed);
    if (!source.startsWith(installedRoot)) throw new Error(`Runtime package is outside the installed tree: ${name}`);
    const metadata = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    if (requiredVersion && metadata.version !== requiredVersion) throw new Error(`Runtime package version differs from the lock: ${name}`);

    const visible = search(target, name).find((path) => placed.has(path));
    if (visible && placed.get(visible) === source) return;
    const path = join(visible ? target : destination, "node_modules", name);
    if (placed.has(path)) throw new Error(`Conflicting runtime package placement: ${name}`);
    placed.set(path, source);
    pending.push({ source, path, metadata });
    mkdirSync(dirname(path), { recursive: true });
    cpSync(source, path, { recursive: true, filter: (file) => file !== join(source, "node_modules") });
  }

  for (const [name, version] of Object.entries(declared)) place(repo, destination, name, false, version);
  for (const { source, path, metadata } of pending) {
    const optional = metadata.optionalDependencies ?? {};
    for (const name of Object.keys({ ...metadata.dependencies, ...metadata.peerDependencies, ...optional })) {
      place(source, path, name, Object.hasOwn(optional, name) || metadata.peerDependenciesMeta?.[name]?.optional === true);
    }
  }
}

function buildPackages(output, repository) {
  if (!statSync(repository, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("Evidence repository is not a directory: " + repository);
  }
  const runtime = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  for (const file of ["dist/cli.js", "dist/ui/evidence.html"]) {
    if (!existsSync(join(repo, file))) throw new Error("Missing " + file + ". Build dist before packaging.");
  }
  const parent = dirname(output);
  if (existsSync(output)) throw new Error("Output already exists. Choose a new directory.");
  mkdirSync(parent, { recursive: true });
  checkSpace(parent);
  const stage = mkdtempSync(join(parent, "." + basename(output) + "-"));
  try {
    const desktop = join(stage, "desktop");
    const server = join(desktop, "server");
    mkdirSync(server, { recursive: true });
    for (const path of ["package.json", "LICENSE", "schema.sql", "dist"]) {
      cpSync(join(repo, path), join(server, path), { recursive: true });
    }
    copyRuntimeDependencies(server, runtime.dependencies);
    const desktopManifest = join(desktop, "manifest.json");
    const manifest = JSON.parse(readFileSync(join(plugins, "claude-desktop", "manifest.json"), "utf8"));
    manifest.version = runtime.version;
    manifest.compatibility.runtimes.node = runtime.engines.node;
    writeFileSync(desktopManifest, JSON.stringify(manifest, null, 2) + "\n");
    cpSync(join(repo, "assets/flight-case.png"), join(desktop, manifest.icon));

    for (const [wrapper, manifestPath] of [
      ["portable", "plugin.json"],
      ["claude-code", ".claude-plugin/plugin.json"],
    ]) {
      checkSpace(stage);
      const destination = join(stage, wrapper);
      cpSync(join(plugins, wrapper), destination, { recursive: true });
      cpSync(server, join(destination, "server"), { recursive: true });
      const wrapperManifestPath = join(destination, manifestPath);
      const wrapperManifest = JSON.parse(readFileSync(wrapperManifestPath, "utf8"));
      wrapperManifest.version = runtime.version;
      writeFileSync(wrapperManifestPath, JSON.stringify(wrapperManifest, null, 2) + "\n");
    }
    cpSync(join(stage, "portable", "skills"), join(stage, "claude-code", "skills"), { recursive: true });
    const portableConfig = join(stage, "portable", "mcp.json");
    const config = JSON.parse(readFileSync(portableConfig, "utf8"));
    config.mcpServers[manifest.name].env = { EVIDENCE_ROOT: repository };
    writeFileSync(portableConfig, JSON.stringify(config, null, 2) + "\n");
    checkSpace(stage);
    const archive = join(stage, "blackbox.mcpb");
    execFileSync("zip", ["-qr", archive, "manifest.json", manifest.icon, "server"], { cwd: desktop });
    rmSync(desktop, { recursive: true });
    checkSpace(stage);
    renameSync(stage, output);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv.length < 3 || process.argv.length > 4) {
  process.stderr.write("Usage: node scripts/package-desktop-extension.mjs NEW_OUTPUT_DIRECTORY [EVIDENCE_REPOSITORY]\n");
  process.exitCode = 1;
} else {
  try {
    const output = resolve(process.argv[2]);
    buildPackages(output, resolve(process.argv[3] ?? repo));
    process.stdout.write(output + "\n");
  } catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  }
}
