import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { applyEdits, findNodeAtLocation, modify, parseTree } from "jsonc-parser";
import type { ParseError } from "jsonc-parser";
import { z } from "zod";
import { hostSkill } from "./host-skill.js";
import { findHost, hosts, serverName, skillName } from "./hosts.js";
import type { Env, Host, JsonTarget, Server, Target, TomlTarget, YamlTarget } from "./hosts.js";

export type InstallOptions = Env & { stateDir: string; server: Server; root?: string; dryRun?: boolean };
export type UninstallOptions = Env & { stateDir: string };

const configChange = z.object({
  kind: z.literal("config"), file: z.string(), beforeSha: z.string().nullable(), afterSha: z.string(),
  backup: z.string().nullable(), createdDir: z.string().nullable(),
});
const skillChange = z.object({
  kind: z.literal("skill"), file: z.string(), sha: z.string(), preexisting: z.boolean(), createdDir: z.string().nullable(),
});
const manifest = z.object({
  version: z.literal(1), host: z.string(), installedAt: z.string(), server: z.object({ command: z.string(), args: z.array(z.string()) }),
  changes: z.array(z.discriminatedUnion("kind", [configChange, skillChange])),
});
type Manifest = z.infer<typeof manifest>;
type Change = Manifest["changes"][number];

export type Report = { host: string; status: "installed" | "already-installed" | "planned" | "uninstalled"; lines: string[] };

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : null;
const manifestPath = (stateDir: string, host: string) => join(stateDir, "hosts", `${host}.json`);

function writeAtomic(file: string, text: string) {
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
  const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}`);
  writeFileSync(temp, text, { flag: "wx", mode });
  renameSync(temp, file);
}

function ensureDir(dir: string): string | null {
  let top: string | null = null;
  for (let current = dir; !existsSync(current); current = dirname(current)) top = current;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return top;
}

function removeEmptyDirs(from: string, top: string | null) {
  if (!top) return;
  for (let current = from; current.startsWith(top); current = dirname(current)) {
    if (!existsSync(current) || readdirSync(current).length) return;
    rmdirSync(current);
    if (current === top) return;
  }
}

function jsonTree(text: string, file: string) {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length || tree?.type !== "object") throw new Error(`${file} is not a JSON object. Fix it before installing.`);
  return tree;
}

function jsonFormatting(text: string) {
  const indent = /\n([ \t]+)["}\]]/.exec(text)?.[1] ?? "  ";
  return { insertSpaces: !indent.startsWith("\t"), tabSize: indent.startsWith("\t") ? 1 : indent.length, eol: text.includes("\r\n") ? "\r\n" : "\n" };
}

const json = {
  has(text: string, target: JsonTarget, file: string) {
    if (!text.trim()) return false;
    return findNodeAtLocation(jsonTree(text, file), [...target.key, serverName]) !== undefined;
  },
  add(before: string | null, target: JsonTarget, server: Server, file: string) {
    const text = before?.trim() ? before : "{}\n";
    if (json.has(text, target, file)) throw new Error(`${file} already has a "${serverName}" entry. Remove it first.`);
    const edits = modify(text, [...target.key, serverName], target.entry(server), { formattingOptions: jsonFormatting(text) });
    return applyEdits(text, edits);
  },
  remove(text: string, target: JsonTarget, file: string) {
    if (!json.has(text, target, file)) return null;
    return applyEdits(text, modify(text, [...target.key, serverName], undefined, { formattingOptions: jsonFormatting(text) }));
  },
};

function splitLines(text: string) {
  const trailing = text.endsWith("\n");
  return { lines: (trailing ? text.slice(0, -1) : text).split("\n"), trailing };
}
const joinLines = (lines: string[], trailing: boolean) => lines.length ? lines.join("\n") + (trailing ? "\n" : "") : "";
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const quoted = (value: string) => JSON.stringify(value);

const toml = {
  header(target: TomlTarget) {
    const name = `(?:"${serverName}"|'${serverName}'|${serverName})`;
    return {
      table: new RegExp(`^\\s*\\[\\s*${escape(target.table)}\\s*\\.\\s*${name}\\s*\\]`),
      child: new RegExp(`^\\s*\\[\\s*${escape(target.table)}\\s*\\.\\s*${name}\\s*\\.`),
      dotted: new RegExp(`^\\s*${escape(target.table)}\\s*\\.\\s*${name}\\s*[.=]`),
      inline: new RegExp(`^\\s*${escape(target.table)}\\s*=`),
    };
  },
  has(text: string, target: TomlTarget, file: string) {
    const { table, child, dotted, inline } = toml.header(target);
    const lines = text.split("\n");
    if (lines.some((line) => inline.test(line))) throw new Error(`${file} defines ${target.table} inline. Move it to [${target.table}.NAME] tables first.`);
    return lines.some((line) => table.test(line) || child.test(line) || dotted.test(line));
  },
  add(before: string | null, target: TomlTarget, server: Server, file: string) {
    const base = before ?? "";
    if (toml.has(base, target, file)) throw new Error(`${file} already has a "${serverName}" entry. Remove it first.`);
    const block = `[${target.table}.${serverName}]\ncommand = ${quoted(server.command)}\nargs = [${server.args.map(quoted).join(", ")}]\n`;
    const separator = base === "" || base.endsWith("\n\n") ? "" : base.endsWith("\n") ? "\n" : "\n\n";
    return base + separator + block;
  },
  remove(text: string, target: TomlTarget, file: string) {
    if (!toml.has(text, target, file)) return null;
    const { table, child } = toml.header(target);
    const { lines, trailing } = splitLines(text);
    const start = lines.findIndex((line) => table.test(line));
    if (start < 0) throw new Error(`${file} defines "${serverName}" outside a [${target.table}.${serverName}] table. Remove it by hand.`);
    let end = start + 1;
    while (end < lines.length && !(/^\s*\[/.test(lines[end]) && !child.test(lines[end]))) end++;
    if (end < lines.length) while (end > start + 1 && lines[end - 1].trim() === "") end--;
    lines.splice(start, end - start);
    if (start > 0 && start < lines.length && lines[start - 1].trim() === "" && lines[start].trim() === "") lines.splice(start, 1);
    if (start === lines.length) while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    return joinLines(lines, trailing);
  },
};

const yaml = {
  locate(lines: string[], target: YamlTarget, file: string) {
    const section = lines.findIndex((line) => new RegExp(`^${escape(target.section)}:\\s*(#.*)?$`).test(line));
    if (section < 0 && lines.some((line) => line.startsWith(`${target.section}:`))) {
      throw new Error(`${file} writes ${target.section} in flow style. Use a block mapping first.`);
    }
    if (section < 0) return null;
    let end = section + 1;
    while (end < lines.length && (lines[end].trim() === "" || lines[end].trimStart().startsWith("#") || /^\s/.test(lines[end]))) end++;
    const child = lines.slice(section + 1, end).find((line) => line.trim() && !line.trimStart().startsWith("#"));
    const indent = child ? /^(\s*)/.exec(child)![1] : "  ";
    const entry = lines.findIndex((line, index) => index > section && index < end &&
      new RegExp(`^${indent}(?:${serverName}|"${serverName}"|'${serverName}'):\\s*(#.*)?$`).test(line));
    return { section, end, indent, entry };
  },
  has(text: string, target: YamlTarget, file: string) {
    const found = yaml.locate(splitLines(text).lines, target, file);
    return found !== null && found.entry >= 0;
  },
  add(before: string | null, target: YamlTarget, server: Server, file: string) {
    const base = before ?? "";
    const { lines, trailing } = splitLines(base);
    const found = base ? yaml.locate(lines, target, file) : null;
    if (found && found.entry >= 0) throw new Error(`${file} already has a "${serverName}" entry. Remove it first.`);
    const indent = found?.indent ?? "  ";
    const field = indent + indent;
    const block = [
      `${indent}${serverName}:`, `${field}name: Blackbox`, `${field}description: Read signed feature verification evidence`,
      `${field}type: stdio`, `${field}cmd: ${quoted(server.command)}`, `${field}args:`,
      ...server.args.map((arg) => `${field}${indent}- ${quoted(arg)}`),
      `${field}envs: {}`, `${field}env_keys: []`, `${field}timeout: 300`, `${field}enabled: true`, `${field}bundled: null`,
    ];
    if (!base) return [`${target.section}:`, ...block].join("\n") + "\n";
    if (found) lines.splice(found.section + 1, 0, ...block);
    else lines.push(`${target.section}:`, ...block);
    return joinLines(lines, trailing || !found);
  },
  remove(text: string, target: YamlTarget, file: string) {
    const { lines, trailing } = splitLines(text);
    const found = yaml.locate(lines, target, file);
    if (!found || found.entry < 0) return null;
    let end = found.entry + 1;
    while (end < found.end && (lines[end].trim() === "" || /^(\s*)/.exec(lines[end])![1].length > found.indent.length)) end++;
    while (end > found.entry + 1 && lines[end - 1].trim() === "") end--;
    lines.splice(found.entry, end - found.entry);
    return joinLines(lines, trailing);
  },
};

function edit(target: Target) {
  switch (target.format) {
    case "json": return {
      has: (text: string, file: string) => json.has(text, target, file),
      add: (before: string | null, server: Server, file: string) => json.add(before, target, server, file),
      remove: (text: string, file: string) => json.remove(text, target, file),
    };
    case "toml": return {
      has: (text: string, file: string) => toml.has(text, target, file),
      add: (before: string | null, server: Server, file: string) => toml.add(before, target, server, file),
      remove: (text: string, file: string) => toml.remove(text, target, file),
    };
    case "yaml": return {
      has: (text: string, file: string) => yaml.has(text, target, file),
      add: (before: string | null, server: Server, file: string) => yaml.add(before, target, server, file),
      remove: (text: string, file: string) => yaml.remove(text, target, file),
    };
  }
}

export function activeTargets(host: Host, env: Env) {
  return host.targets.filter((target) => !target.when || existsSync(target.when(env)));
}

function readManifest(stateDir: string, host: string): Manifest | null {
  const text = read(manifestPath(stateDir, host));
  return text === null ? null : manifest.parse(JSON.parse(text));
}

function otherSkillOwners(stateDir: string, host: string, file: string) {
  const dir = join(stateDir, "hosts");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".json") && name !== `${host}.json`)
    .map((name) => readManifest(stateDir, name.slice(0, -5)))
    .filter((entry): entry is Manifest => entry !== null && entry.changes.some((change) => change.kind === "skill" && change.file === file))
    .map((entry) => entry.host);
}

function checkPlatform(env: Env) {
  if (env.platform === "win32") throw new Error("Windows host paths are not mapped yet. Use the manual MCP configuration in the README.");
}

export function install(name: string, options: InstallOptions): Report {
  checkPlatform(options);
  const host = findHost(name);
  if (host.needsRoot && !options.root) throw new Error(`${host.name} does not start servers in your repository. Pass --root PATH.`);
  const existing = readManifest(options.stateDir, host.id);
  if (existing) return { host: host.id, status: "already-installed", lines: [`${host.name} is already installed. Run blackbox uninstall ${host.id} first to reinstall.`] };
  const planned = activeTargets(host, options).map((target) => {
    const file = target.file(options);
    const before = read(file);
    return { file, before, after: edit(target).add(before, options.server, file) };
  });
  const skillFile = host.skills ? join(host.skills(options), skillName, "SKILL.md") : null;
  const skillBefore = skillFile ? read(skillFile) : null;
  const skillOwners = skillFile ? otherSkillOwners(options.stateDir, host.id, skillFile) : [];
  if (skillFile && skillBefore !== null && skillBefore !== hostSkill && !skillOwners.length) {
    throw new Error(`${skillFile} exists and was not written by Blackbox. Move it aside first.`);
  }
  const lines = [
    ...planned.map(({ file, before }) => `${before === null ? "Create" : "Edit"} ${file}: add MCP server "${serverName}"`),
    ...(skillFile ? [`${skillBefore === null ? "Create" : "Keep"} ${skillFile}`] : []),
  ];
  if (options.dryRun) return { host: host.id, status: "planned", lines };

  const stamp = new Date().toISOString();
  const backupDir = join(options.stateDir, "backups", host.id, stamp.replace(/[:.]/g, "-"));
  const changes: Change[] = [];
  try {
    planned.forEach(({ file, before, after }, index) => {
      let backup: string | null = null;
      if (before !== null) {
        mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        backup = join(backupDir, `${index}-${basename(file)}`);
        writeFileSync(backup, before, { flag: "wx", mode: 0o600 });
      }
      const createdDir = ensureDir(dirname(file));
      writeAtomic(file, after);
      changes.push({ kind: "config", file, beforeSha: before === null ? null : sha(before), afterSha: sha(after), backup, createdDir });
    });
    if (skillFile) {
      const createdDir = ensureDir(dirname(skillFile));
      if (skillBefore !== hostSkill) writeAtomic(skillFile, hostSkill);
      changes.push({ kind: "skill", file: skillFile, sha: sha(hostSkill), preexisting: skillBefore === hostSkill && !skillOwners.length, createdDir });
    }
    const record: Manifest = { version: 1, host: host.id, installedAt: stamp, server: options.server, changes };
    ensureDir(join(options.stateDir, "hosts"));
    writeAtomic(manifestPath(options.stateDir, host.id), JSON.stringify(record, null, 2) + "\n");
  } catch (error) {
    revert(host, options, changes);
    throw error;
  }
  return { host: host.id, status: "installed", lines: [...lines, ...(planned.some(({ before }) => before !== null) ? [`Backups in ${backupDir}`] : [])] };
}

function revert(host: Host, env: UninstallOptions, changes: Change[]) {
  const lines: string[] = [];
  const targets = new Map(activeTargets(host, env).concat(host.targets).map((target) => [target.file(env), target]));
  for (const change of [...changes].reverse()) {
    if (change.kind === "skill") {
      const owners = otherSkillOwners(env.stateDir, host.id, change.file);
      const current = read(change.file);
      if (change.preexisting || owners.length) lines.push(`Keep ${change.file}${owners.length ? ` (also used by ${owners.join(", ")})` : ""}`);
      else if (current !== null && sha(current) !== change.sha) lines.push(`Keep ${change.file}: it changed after install`);
      else {
        rmSync(change.file, { force: true });
        removeEmptyDirs(dirname(change.file), change.createdDir ?? dirname(change.file));
        lines.push(`Remove ${change.file}`);
      }
      continue;
    }
    const current = read(change.file);
    const target = targets.get(change.file);
    if (current === null) {
      lines.push(`Skip ${change.file}: it no longer exists`);
    } else if (sha(current) === change.afterSha) {
      if (change.backup === null) {
        rmSync(change.file);
        removeEmptyDirs(dirname(change.file), change.createdDir);
        lines.push(`Remove ${change.file}: it did not exist before install`);
      } else {
        writeAtomic(change.file, readFileSync(change.backup, "utf8"));
        lines.push(`Restore ${change.file} byte for byte`);
      }
    } else if (!target) {
      lines.push(`Skip ${change.file}: no adapter target matches it`);
    } else {
      const removed = edit(target).remove(current, change.file);
      if (removed === null) lines.push(`Skip ${change.file}: the "${serverName}" entry is already gone`);
      else {
        writeAtomic(change.file, removed);
        lines.push(`Remove "${serverName}" from ${change.file}; it changed after install, so other edits were kept`);
      }
    }
  }
  return lines;
}

export function uninstall(name: string, options: UninstallOptions): Report {
  checkPlatform(options);
  const host = findHost(name);
  const record = readManifest(options.stateDir, host.id);
  if (!record) throw new Error(`${host.name} is not installed by Blackbox.`);
  const lines = revert(host, options, record.changes);
  rmSync(manifestPath(options.stateDir, host.id));
  return { host: host.id, status: "uninstalled", lines };
}

export function hostStatus(env: Env & { stateDir: string }) {
  return hosts.map((host) => {
    const targets = activeTargets(host, env).map((target) => {
      const file = target.file(env);
      const text = read(file);
      let configured: boolean | "unreadable" = false;
      try { configured = text !== null && edit(target).has(text, file); } catch { configured = "unreadable"; }
      return { file, exists: text !== null, configured };
    });
    return { host, installed: readManifest(env.stateDir, host.id) !== null, targets };
  });
}
