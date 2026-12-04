import { join } from "node:path";
import { ToolError } from "./tool-errors.js";

export type Tier = "views" | "mod" | "text" | "cli";

export type Server = { command: string; args: string[] };

export type Env = { home: string; platform: NodeJS.Platform };

export type JsonTarget = {
  format: "json"; file: (env: Env) => string; key: string[]; entry: (server: Server) => unknown;
  when?: (env: Env) => string;
};
export type TomlTarget = { format: "toml"; file: (env: Env) => string; table: string; when?: (env: Env) => string };
export type YamlTarget = { format: "yaml"; file: (env: Env) => string; section: string; when?: (env: Env) => string };
export type Target = JsonTarget | TomlTarget | YamlTarget;

export type Surface = { name: string; tier: Tier; basis: string };

export type Host = {
  id: string;
  name: string;
  aliases: string[];
  rank: number;
  surfaces: Surface[];
  targets: Target[];
  skills?: (env: Env) => string;
  needsRoot?: boolean;
  sources: string[];
};

export const serverName = "blackbox";
export const skillName = "blackbox-evidence";

const home = (...parts: string[]) => ({ home }: Env) => join(home, ...parts);
const appSupport = (...parts: string[]) => ({ home, platform }: Env) =>
  platform === "darwin" ? join(home, "Library", "Application Support", ...parts) : join(home, ".config", ...parts);
const stdio = ({ command, args }: Server) => ({ command, args });
const typedStdio = ({ command, args }: Server) => ({ type: "stdio", command, args });

export const hosts: Host[] = [
  {
    id: "claude-code", name: "Claude Code", aliases: ["claude"], rank: 1,
    surfaces: [
      { name: "Terminal", tier: "mod", basis: "No MCP Apps in the MCP extension matrix (2026-12-03). The Blackbox Claude Code plugin's mod draws the card, timeline and map (proven in Stage 3). blackbox install alone gives text." },
      { name: "Desktop Code tab", tier: "mod", basis: "Same Claude Code runtime and mod. blackbox install alone gives text." },
      { name: "VS Code and JetBrains", tier: "text", basis: "Tool results render as text." },
    ],
    targets: [{ format: "json", file: home(".claude.json"), key: ["mcpServers"], entry: typedStdio }],
    skills: home(".claude", "skills"),
    sources: ["https://code.claude.com/docs/en/mcp", "https://modelcontextprotocol.io/extensions/client-matrix"],
  },
  {
    id: "copilot", name: "GitHub Copilot", aliases: ["github-copilot", "vscode"], rank: 2,
    surfaces: [
      { name: "VS Code agent mode", tier: "views", basis: "MCP Apps listed in the matrix. VS Code marks it experimental behind chat.mcp.apps.enabled." },
      { name: "Copilot CLI", tier: "text", basis: "Terminal tool output." },
    ],
    targets: [{ format: "json", file: home(".copilot", "mcp-config.json"), key: ["mcpServers"],
      entry: ({ command, args }) => ({ type: "local", command, args, tools: ["*"] }) }],
    skills: home(".copilot", "skills"),
    sources: ["https://code.visualstudio.com/docs/agents/reference/mcp-configuration", "https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers"],
  },
  {
    id: "codex", name: "Codex", aliases: ["chatgpt", "openai-codex"], rank: 3,
    surfaces: [
      { name: "ChatGPT desktop (Codex app)", tier: "views", basis: "Proven live in Blackbox Stage 3 (2026-12-04): card, timeline and map in both themes." },
      { name: "Codex CLI", tier: "text", basis: "Terminal tool output." },
      { name: "IDE extension", tier: "text", basis: "Shares config.toml. View rendering not documented." },
    ],
    targets: [{ format: "toml", file: home(".codex", "config.toml"), table: "mcp_servers" }],
    skills: home(".agents", "skills"),
    sources: ["https://learn.chatgpt.com/docs/extend/mcp?surface=cli", "https://developers.openai.com/codex/skills"],
  },
  {
    id: "cursor", name: "Cursor / Grok Build desktop", aliases: ["grok-build-desktop"], rank: 4,
    surfaces: [
      { name: "Desktop app and Agents Window", tier: "views", basis: "MCP Apps listed in the matrix. Grok Build docs list Apps (extension) as supported." },
      { name: "cursor-agent CLI", tier: "text", basis: "Terminal tool output." },
    ],
    targets: [{ format: "json", file: home(".cursor", "mcp.json"), key: ["mcpServers"], entry: stdio }],
    skills: home(".cursor", "skills"),
    sources: ["https://docs.grok.com/build/agents-window/mcp", "https://cursor.com/docs/skills"],
  },
  {
    id: "opencode", name: "OpenCode", aliases: [], rank: 5,
    surfaces: [{ name: "TUI", tier: "text", basis: "MCP Apps not listed in the matrix." }],
    targets: [{ format: "json", file: home(".config", "opencode", "opencode.json"), key: ["mcp", "servers"],
      entry: ({ command, args }) => ({ type: "local", command: [command, ...args] }) }],
    skills: home(".config", "opencode", "skills"),
    sources: ["https://opencode.ai/docs/mcp-servers/", "https://opencode.ai/docs/config/"],
  },
  {
    id: "antigravity", name: "Google Antigravity", aliases: ["agy"], rank: 6,
    surfaces: [
      { name: "Antigravity App", tier: "views", basis: "Antigravity docs: a tool's ui:// resource renders inline, in the side panel or full page." },
      { name: "Antigravity IDE", tier: "text", basis: "Docs name only the App as rendering views." },
      { name: "Antigravity CLI", tier: "text", basis: "Docs: the CLI uses the plain-text content." },
    ],
    targets: [{ format: "json", file: home(".gemini", "config", "mcp_config.json"), key: ["mcpServers"], entry: stdio }],
    skills: home(".gemini", "config", "skills"),
    sources: ["https://antigravity.google/docs/mcp?tab=ide", "https://antigravity.google/docs/skills"],
  },
  {
    id: "gemini-cli", name: "Gemini CLI", aliases: ["gemini"], rank: 7,
    surfaces: [{ name: "Terminal", tier: "text", basis: "MCP docs cover tools and prompts only." }],
    targets: [{ format: "json", file: home(".gemini", "settings.json"), key: ["mcpServers"], entry: stdio }],
    skills: home(".gemini", "skills"),
    sources: ["https://geminicli.com/docs/tools/mcp-server/", "https://geminicli.com/docs/cli/skills/"],
  },
  {
    id: "grok-build", name: "Grok Build TUI", aliases: ["grok"], rank: 8,
    surfaces: [{ name: "Terminal UI", tier: "text", basis: "Config reference documents no MCP UI rendering." }],
    targets: [{ format: "toml", file: home(".grok", "config.toml"), table: "mcp_servers" }],
    skills: home(".grok", "skills"),
    sources: ["https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/26-config-reference.md"],
  },
  {
    id: "cline", name: "Cline", aliases: [], rank: 9,
    surfaces: [
      { name: "VS Code extension", tier: "text", basis: "MCP Apps not listed in the matrix." },
      { name: "Cline CLI", tier: "text", basis: "Terminal tool output." },
    ],
    targets: [
      { format: "json", file: home(".cline", "data", "settings", "cline_mcp_settings.json"), key: ["mcpServers"],
        entry: ({ command, args }) => ({ command, args, disabled: false }) },
      { format: "json", file: appSupport("Code", "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"),
        key: ["mcpServers"], entry: ({ command, args }) => ({ command, args, disabled: false }),
        when: appSupport("Code", "User", "globalStorage", "saoudrizwan.claude-dev") },
    ],
    skills: home(".cline", "skills"),
    sources: ["https://docs.cline.bot/mcp/configuring-mcp-servers", "https://docs.cline.bot/customization/skills"],
  },
  {
    id: "goose", name: "Goose", aliases: [], rank: 10,
    surfaces: [
      { name: "Goose Desktop", tier: "views", basis: "MCP Apps listed in the matrix." },
      { name: "Goose CLI", tier: "text", basis: "Terminal tool output." },
    ],
    targets: [{ format: "yaml", file: home(".config", "goose", "config.yaml"), section: "extensions" }],
    skills: home(".agents", "skills"),
    sources: ["https://goose-docs.ai/docs/getting-started/using-extensions", "https://goose-docs.ai/docs/guides/context-engineering/using-skills"],
  },
  {
    id: "zed", name: "Zed agent", aliases: [], rank: 11,
    surfaces: [{ name: "Agent panel", tier: "text", basis: "Zed documents MCP tools and prompts only." }],
    targets: [{ format: "json", file: home(".config", "zed", "settings.json"), key: ["context_servers"],
      entry: ({ command, args }) => ({ command, args, env: {} }) }],
    skills: home(".agents", "skills"),
    sources: ["https://zed.dev/docs/ai/mcp", "https://zed.dev/docs/ai/skills"],
  },
  {
    id: "amp", name: "Amp", aliases: ["ampcode"], rank: 12,
    surfaces: [{ name: "CLI and editor", tier: "text", basis: "Amp loads MCP Apps only from remote servers saved on ampcode.com. Blackbox is a local server." }],
    targets: [{ format: "json", file: home(".config", "amp", "settings.json"), key: ["amp.mcpServers"], entry: stdio }],
    skills: home(".config", "amp", "skills"),
    sources: ["https://ampcode.com/docs/customize/mcp", "https://ampcode.com/docs/cli/settings", "https://ampcode.com/manual/agent-skills.md"],
  },
  {
    id: "claude-desktop", name: "Claude Desktop (chat)", aliases: [], rank: 13,
    surfaces: [{ name: "Chat", tier: "views", basis: "Proven live in Blackbox Stage 3 (2026-12-04): card, timeline and map in both themes." }],
    targets: [{ format: "json", file: appSupport("Claude", "claude_desktop_config.json"), key: ["mcpServers"], entry: stdio }],
    needsRoot: true,
    sources: ["https://modelcontextprotocol.io/extensions/client-matrix"],
  },
];

export function findHost(name: string): Host {
  const wanted = name.toLowerCase();
  const host = hosts.find(({ id, aliases }) => id === wanted || aliases.includes(wanted));
  if (!host) throw new ToolError(`Unknown host ${name}`, "blackbox hosts");
  return host;
}

export function bestTier(host: Host): Tier {
  const order: Tier[] = ["views", "mod", "text", "cli"];
  return order.find((tier) => host.surfaces.some((surface) => surface.tier === tier)) ?? "cli";
}
