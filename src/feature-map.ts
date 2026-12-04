import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { featureMap, sha256 } from "./model.js";
import type { Feature } from "./model.js";

export function repoPath(root: string, path: string): string {
  const file = resolve(root, path);
  const fromRoot = relative(root, file);
  if (isAbsolute(path) || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`Path escapes repository: ${path}`);
  }
  return file;
}

export function fileDigest(root: string, path: string): string | null {
  const file = repoPath(root, path);
  try {
    const actual = relative(realpathSync(root), realpathSync(file));
    repoPath(root, actual);
    return sha256(readFileSync(file));
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "EISDIR"].includes(String(error.code))) return null;
    throw error;
  }
}

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
const code = (line: string) => Array.from(line.matchAll(/`([^`]+)`/gu), (match) => match[1]);
const columns = (row: string) => row.trim().replace(/^\||\|$/gu, "").split(/(?<!\\)\|(?![^`]*`(?:[^`]*`[^`]*`)*[^`]*$)/gu).map((cell) => cell.trim());

export function parseFeatureFile(path: string, content: string | Buffer): Feature[] {
  const body = content.toString().replace(/\r\n/gu, "\n");
  const file = basename(path, ".md");
  if (file.toLowerCase() === "readme") return [];
  const sections = new Map<string, string>();
  const headings = [...body.matchAll(/^##\s+(.+)$/gmu)];
  for (const [index, heading] of headings.entries()) {
    sections.set(heading[1].toLowerCase().trim(), body.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim());
  }
  const source = [
    ...[...sections].filter(([name]) => /\bsources?\b/u.test(name)).flatMap(([, text]) => code(text)),
    ...[...body.matchAll(/^Sources?:[^\n]+(?:\n[^\n]+)*/gmu)].flatMap(([text]) => code(text)),
  ];
  const sourcePaths = [...new Set(source.filter((value) => /^[\w.-]+\/[\w./-]+\.[\w-]+$/u.test(value) && !value.split("/").includes("..")))].sort();
  const entryPoint = [...sections].find(([name]) => /entry points|user pov|prerequisites and reach|^reach and drive$|^setup$/u.test(name))?.[1] ?? "";
  const drives = [...sections].filter(([name]) => /^(driving|drive|how to drive|reach and drive|observable success)/u.test(name)).map(([, text]) => text);
  const explicit = [...(sections.get("sub-features") ?? "").matchAll(/^\s*[-*]\s+`([^\s`]+)`\s*(.*)$/gmu)];
  const rows = new Map<string, { title: string; recipe: string[] }>();
  for (const match of explicit) rows.set(match[1], { title: match[2] || match[1], recipe: drives });
  if (!explicit.length) {
    const lines = body.split("\n");
    for (let index = 0; index + 2 < lines.length; index++) {
      if (!/^\s*\|\s*Feature(?: group)?\s*\|/iu.test(lines[index]) || !/^\s*\|\s*:?-{3}/u.test(lines[index + 1])) continue;
      for (index += 2; index < lines.length && /^\s*\|/u.test(lines[index]); index++) {
        const [title, ...recipe] = columns(lines[index]);
        if (!title || !recipe.some(Boolean)) continue;
        const subfeature = /^\s*`([a-z0-9-]+)`\s*$/u.exec(title)?.[1] ?? slug(title);
        if (!subfeature) continue;
        const previous = rows.get(subfeature);
        if (previous) previous.recipe.push(...recipe);
        else rows.set(subfeature, { title, recipe });
      }
    }
  }
  for (const [name, text] of sections) {
    if (explicit.length || !/recipe|feature|additions/u.test(name)) continue;
    for (const match of text.matchAll(/^###\s+(.+?)(?:\n|$)([\s\S]*?)(?=^###\s|$(?![\s\S]))/gmu)) {
      const subfeature = slug(match[1]);
      if (subfeature && !rows.has(subfeature)) rows.set(subfeature, { title: match[1], recipe: [match[2].trim()] });
    }
  }
  if (!rows.size) {
    const title = /^#\s+(.+)$/mu.exec(body)?.[1] ?? file;
    rows.set(file, { title, recipe: drives.length ? drives : [body.trim()] });
  }
  return [...rows].map(([subfeature, row]) => ({
    ...row, id: `${file}#${subfeature}`, path, subfeature, fileDigest: sha256(content), entryPoint, sourcePaths,
  }));
}

export function loadFeatureMap(root: string, directory: string): Feature[] {
  const path = relative(root, resolve(root, directory));
  const rows = readdirSync(repoPath(root, path), { withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith(".md"))
    .sort((a, b) => a.name < b.name ? -1 : 1)
    .flatMap((file) => {
      const name = relative(root, resolve(root, path, file.name)).split(sep).join("/");
      return parseFeatureFile(name, readFileSync(repoPath(root, name)));
    });
  return featureMap.parse(rows);
}
