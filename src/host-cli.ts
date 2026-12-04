import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostStatus, install, uninstall } from "./host-install.js";
import { bestTier } from "./hosts.js";

export const hostCommands = {
  hosts: { args: "", options: {} },
  install: { args: "HOST", options: { "dry-run": "boolean" } },
  uninstall: { args: "HOST", options: {} },
} as const;

type HostCommand = keyof typeof hostCommands;

export function isHostCommand(name: string): name is HostCommand {
  return Object.hasOwn(hostCommands, name);
}

export function stateDirectory() {
  return process.env.XDG_STATE_HOME ? join(process.env.XDG_STATE_HOME, "blackbox") : join(homedir(), ".local", "state", "blackbox");
}

export function runHostCommand(name: HostCommand, input: {
  positionals: string[]; values: Record<string, string | boolean | undefined>; emit: (text: string, structured?: unknown) => void;
}) {
  const env = { home: homedir(), platform: process.platform, stateDir: stateDirectory() };
  const option = (key: string) => typeof input.values[key] === "string" ? resolve(input.values[key]) : undefined;
  if (name === "hosts") {
    const rows = hostStatus(env);
    const text = rows.map(({ host, installed, targets }) => [
      host.id.padEnd(15), bestTier(host).padEnd(6), (installed ? "installed" : "-").padEnd(10),
      targets.map(({ file, exists, configured }) => `${file.replace(env.home, "~")}${configured === true ? " (has blackbox)" : configured === "unreadable" ? " (unreadable)" : exists ? "" : " (absent)"}`).join(", "),
    ].join(" ")).join("\n");
    input.emit(text, rows.map(({ host, installed, targets }) => ({
      id: host.id, name: host.name, rank: host.rank, tier: bestTier(host), surfaces: host.surfaces, installed, targets,
    })));
    return;
  }
  const [hostName] = input.positionals;
  if (name === "uninstall") {
    const report = uninstall(hostName, env);
    input.emit(report.lines.join("\n"), report);
    return;
  }
  const root = option("root");
  const store = option("store");
  const cli = realpathSync(fileURLToPath(new URL("./cli.js", import.meta.url)));
  const server = {
    command: process.execPath,
    args: [cli, "serve", "--stdio", ...(root ? ["--root", root] : []), ...(store ? ["--store", store] : [])],
  };
  const report = install(hostName, { ...env, server, root, dryRun: input.values["dry-run"] === true });
  input.emit(report.lines.join("\n"), report);
}
