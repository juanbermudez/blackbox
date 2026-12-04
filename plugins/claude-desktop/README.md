# Local desktop packages

From the repository root, build `dist` with the pinned project tools, then package the existing build into a new directory:

```sh
pnpm build
node scripts/package-desktop-extension.mjs plugins/claude-desktop/.local/stage3 /path/to/evidence/repository
```

The package step copies the production dependency tree installed by `pnpm install --frozen-lockfile` and needs `zip` on PATH. All three outputs include the same CLI, MCP server, MCP Apps resource, schema, and production dependencies.

- `blackbox.mcpb` is a Claude Desktop extension. Its Evidence repository directory should contain the `.evidence` store. The host's Node runtime must satisfy the manifest's version requirement.
- `claude-code/` is the complete Claude Code plugin for `claude --plugin-dir`. Its stdio server reads the current Claude project. Claude Code 2.1.331 is the tested mod runtime. The terminal shows a text chart, and the desktop and VS Code mod surfaces can use the SVG chart.
- `portable/` is the portable local-execution plugin for ChatGPT desktop and Codex. Point a local plugin source at this folder. The package step sets `EVIDENCE_ROOT` to the supplied repository, defaulting to the build checkout. Change that setting in the prepared `mcp.json` when moving the plugin to another repository or machine.

The packages launch read-only MCP. The portable and Claude Code packages also include the same read and record skills. Recording runs through the CLI in an authorized local shell.
