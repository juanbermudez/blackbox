# <img src="assets/flight-case.svg" width="32" height="32" alt=""> Blackbox

Blackbox keeps the proof when a coding agent says a feature works. The agent
records what it did and what it saw. You open the result and see whether it
held up, without reading logs.

Everything stays in a local SQLite file in your repository. No account and no
network are needed.

## What you see

<img src="assets/proof-view.png" alt="A Blackbox proof: verdict, one slow-frame issue, the frame-time chart, the matching screenshot and two sessions">

- **Verdict.** One plain line: *Verified on this build*, *Verified with
  issues*, *Verification failed* or *Couldn't verify*, with the reason.
- **Issues.** Each names its step and how far it missed, for example *Step 3 ·
  Slow frame · 134 ms over the 50 ms budget*. Selecting one moves the chart and
  screenshot to that moment.
- **Recording.** The screenshot kept at each moment, a replay of the kept
  frames, and the video when one was attached.
- **Compare.** The same moment in an earlier attempt or session, side by side,
  so you can see what changed.
- **Sessions.** Every sealed run of the feature, numbered, with its outcome and
  whether it ran on the same build.

Hosts that draw MCP Apps views (Claude Desktop, the ChatGPT desktop app and
others in the table below) show this view inline and full screen. Claude Code
shows it through its plugin pane. Everywhere else, the same answer arrives as
short text. `blackbox report PROOF > proof.html` writes it as a standalone
page, and `--format md` writes a pull request comment.

## For your agent

### Install

Blackbox is not on npm yet. The unscoped `blackbox` package on npm belongs to
someone else, so do not install that. Build from source with Node 22.19 or
newer and pnpm 9.15:

```sh
git clone https://github.com/juanbermudez/blackbox.git
cd blackbox
pnpm install --frozen-lockfile
pnpm build
mkdir -p ~/.local/bin
ln -sf "$PWD/dist/cli.js" ~/.local/bin/blackbox
blackbox hosts
```

`~/.local/bin` must be on your `PATH`. Without the link, run
`node /path/to/blackbox/dist/cli.js` wherever this README says `blackbox`.

### The loop

The agent records each step it drives, then seals the run. Run these from the
repository under test. Set `BLACKBOX_OUTPUT=compact` so every result is one
line of JSON.

```sh
export EVIDENCE_RUN=smoke BLACKBOX_OUTPUT=compact
blackbox map sync features                 # {"map":"features","recipes":1}
blackbox run start --doctor stamp.json     # {"run":"smoke"}
blackbox step begin --feature composer#send --surface browser \
  --intent 'Send a message' --expect 'The message stays after reload'   # {"step":1}
blackbox observe --got 'The message stayed after reload' --result pass  # {"step":1}
blackbox verdict verified-live --feature composer#send                 # {"verdict":"verified-live"}
blackbox seal
blackbox show composer#send   # {"passed":1,"proof":"…","steps":1,"verdict":"verified-live"}
blackbox verify smoke         # {"ok":true}
```

`features/` holds one Markdown file per feature, in pstack's feature-map
format. `stamp.json` describes the build under test:

```json
{"instanceId":"local-1","appVersion":"1.0.0","buildCommit":"<40-char commit>","worktreeDirty":false,
 "sourceFingerprint":"<any string>","dataDirDigest":"<64 hex chars>",
 "doctor":{"healthy":true,"checks":[{"name":"App opened","status":"pass"}]}}
```

### MCP tools

`blackbox serve --stdio` opens the catalog read-only. The model sees these
tools:

| Tool | Returns |
|---|---|
| `evidence_status` | Latest sealed verdict for a feature or proof |
| `evidence_show_proof` | Verdict, issues and the proof view |
| `evidence_show_freshness` | Features that need a recheck |
| `evidence_coverage` | Proven and missing entry points |
| `evidence_stale` | Features changed since they were verified |
| `evidence_query` | A page of events or frame times |
| `evidence_diff` | What changed between two proofs |
| `evidence_pack` | A token-budgeted evidence pack |

Results are short text by default. Pass `detail:true` for ids, commits and
digests. The view's own tools (frames, media, sessions, event pages) are
hidden from the model. Text captured from the app under test is returned as
marked, length-capped data, never as instructions.

### Skills

`blackbox install HOST` adds one skill, `blackbox-evidence`: read with the
tools above and record with the loop. The portable plugin in
`plugins/portable/skills` splits the same guidance into `evidence-record` and
`evidence-read`.

### Errors name the fix

Every error says what went wrong and the exact command that fixes it. With
`--compact` it is JSON on stderr:

```text
$ blackbox verdict blocked --feature composer#send
blackbox: error: Run smoke is sealed; fix: blackbox run start --run NEW_ID --doctor STAMP.json

$ blackbox verdict verified-live --run retry --feature composer#send --compact
{"error":"Step 2: the check was changed before this passed","fix":"after human approval, blackbox accept-check --run 'retry' --step 2 --by REVIEWER"}
```

### Token cost

Median of three runs, counted with `o200k_base`. "Before" is the release
before the human and agent surfaces were split.

| Surface | Before | Now |
|---|---:|---:|
| MCP tool list the model sees | 974 | 913 |
| Whole CLI loop above, commands and results | 330 | 204 |
| `evidence_status` result | 232 | 69 |
| `evidence_show_proof` result | 411 | 82 |
| Installed skill | 477 | 254 |

`scripts/measure-agent-surface.mjs` reproduces the measurement; see
[docs/surface-audit.md](docs/surface-audit.md).

## Set up a host

`blackbox install HOST` adds a `blackbox` MCP server to the host's
configuration and installs the skill. It runs this checkout's
`dist/cli.js` with the current Node.

```sh
blackbox hosts                      # supported hosts, tier, config path, installed or not
blackbox install codex --dry-run    # print the files it would change
blackbox install codex
blackbox install claude-desktop --root /path/to/repository
blackbox uninstall codex
```

Pass `--root` (and `--store`) for hosts that do not start servers in the
repository, such as Claude Desktop. `uninstall` restores each file byte for
byte when nothing else changed it, and otherwise removes only the Blackbox
entry. Backups live in `$XDG_STATE_HOME/blackbox` (fallback
`~/.local/state/blackbox`). macOS and Linux are supported; Windows paths are
not mapped yet.

Tiers: **views** draws the proof view. **mod** draws it through the Claude Code
plugin in `plugins/claude-code` (`blackbox install` alone gives text there).
**text** shows the tool's text. Each result's first line says which one the
person saw.

| Host (`HOST`) | Best surface and tier | Text surfaces | Config written | Skill folder | Proven live |
|---|---|---|---|---|---|
| Claude Code (`claude-code`) | terminal and desktop Code tab: mod with the plugin | IDE extensions | `~/.claude.json` | `~/.claude/skills` | CLI, 2026-12-04 |
| GitHub Copilot (`copilot`) | VS Code agent mode: views (experimental, `chat.mcp.apps.enabled`) | Copilot CLI | `~/.copilot/mcp-config.json` | `~/.copilot/skills` | no |
| Codex (`codex`) | ChatGPT desktop (Codex app): views | Codex CLI, IDE extension | `~/.codex/config.toml` | `~/.agents/skills` | app; CLI 2026-12-04 |
| Cursor / Grok Build desktop (`cursor`) | desktop app: views | `cursor-agent` | `~/.cursor/mcp.json` | `~/.cursor/skills` | no |
| OpenCode (`opencode`) | text | TUI | `~/.config/opencode/opencode.json` | `~/.config/opencode/skills` | no |
| Google Antigravity (`antigravity`) | Antigravity App: views | IDE, CLI | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills` | CLI, 2026-12-04 |
| Gemini CLI (`gemini-cli`) | text | terminal | `~/.gemini/settings.json` | `~/.gemini/skills` | no |
| Grok Build TUI (`grok-build`) | text | terminal | `~/.grok/config.toml` | `~/.grok/skills` | no |
| Cline (`cline`) | text | VS Code extension, CLI | `~/.cline/data/settings/cline_mcp_settings.json`, plus the VS Code extension's file when installed | `~/.cline/skills` | no |
| Goose (`goose`) | Goose Desktop: views | CLI | `~/.config/goose/config.yaml` | `~/.agents/skills` | no |
| Zed agent (`zed`) | text | agent panel | `~/.config/zed/settings.json` | `~/.agents/skills` | no |
| Amp (`amp`) | text | CLI and editor | `~/.config/amp/settings.json` | `~/.config/amp/skills` | no |
| Claude Desktop (`claude-desktop`) | chat: views | none | `claude_desktop_config.json` | none | app |

Views tiers follow the MCP extension client matrix and each vendor's docs;
only the rows marked proven were drawn live. Antigravity's headless
`agy -p` denies MCP calls unless its session settings allow
`mcp(blackbox/*)`. Hosts without MCP can still run the `blackbox` CLI from
a shell, which prints the same text.

### Manual setup

For a host that is not listed, add a stdio MCP server with absolute paths:

```json
{
  "mcpServers": {
    "blackbox": {
      "command": "/path/to/node",
      "args": ["/path/to/blackbox/dist/cli.js", "serve", "--stdio",
               "--root", "/path/to/repository", "--store", "/path/to/repository/.evidence"]
    }
  }
}
```

For Streamable HTTP, run `blackbox serve --http --port 8810` and point the
client at `http://127.0.0.1:8810/mcp`. Without `--port` it picks a free port
and prints the URL. Hosts without MCP can run `blackbox` from a shell and get
the same text.

## Trust

- A sealed run cannot change. Its id is the SHA-256 of its manifest, and a
  per-device Ed25519 key signs it. `blackbox verify RUN` checks the signature,
  the event chain and every screenshot.
- A signature shows which machine sealed the run and that nothing changed
  since. It does not prove the capture was honest on a compromised machine.
- A run needs a build stamp and a healthy doctor check before it can read
  *Verified*. Blocked and unreachable verdicts must name the missing
  prerequisite.
- Nothing leaves the machine unless you run `blackbox publish`. Publishing
  shows a scrub report first and shares only the catalog by default.
- Browser screenshots mask form fields and nested frames. Keep secrets out of
  step text.

## Internals

### Record and read

Run these from the repository under verification. `--root` overrides that
repository and `--store` overrides its default `.evidence` directory. Ignore
that directory in the repository's Git configuration.

```sh
blackbox map sync path/to/features
blackbox run start --run smoke --doctor stamp.json
blackbox step begin --run smoke --feature composer#send-follow-up --surface browser \
  --recipe submit --intent 'Send a follow-up' --action 'Click Send' \
  --expect 'One new user message remains after reload'
blackbox observe --run smoke --got 'One new user message remained after reload' --result pass
blackbox verdict verified-live --run smoke --feature composer#send-follow-up
blackbox seal --run smoke

blackbox status 'composer#send-follow-up'
blackbox show 'composer#send-follow-up' --step 1
blackbox stale
blackbox query 'composer#send-follow-up' --where 'kind = assertion'
blackbox pack 'composer#send-follow-up' --max-tokens 2000
blackbox verify smoke --compact
blackbox coverage composer
blackbox report 'composer#send-follow-up' > proof.html
blackbox report 'composer#send-follow-up' --format md > pr-comment.md
blackbox export smoke smoke.aeb
blackbox import smoke.aeb --store /path/to/another/store
```

The JSON stamp contains `instanceId`, `appVersion`, `buildCommit`,
`worktreeDirty`, `sourceFingerprint`, `dataDirDigest` and `doctor`. A passing
doctor includes `"healthy": true` and checks with `name` and `status`. The
library never qualifies an unstamped proof as `verified-live`. Use
`--prerequisite` with `blocked` and `verified-unreachable`. The stamp and
feature-map format are accepted by `EvidenceStore.start`. Feature-map files
use pstack's Markdown sections or Markdown recipe tables.

Proof reads use plain language by default. Use `--compact` for a short JSON
summary or `--json` for technical fields. Set `BLACKBOX_OUTPUT=compact` for
a shell recording loop. With one open run, recording commands select it
automatically. `blackbox verify RUN` checks the stored signature, manifest, event
chain and local blobs without exporting or importing the proof.

#### Coverage and outcomes

List entry points as bullets under `## Entry points` or the existing user POV
section. Give each one a stable key such as ``- `sidebar` Open from the sidebar``.
A subsection such as `### send-follow-up` scopes entries to that sub-feature.
Set `--way sidebar` when recording a step. For a blocked entry with no step,
pass `--way sidebar --prerequisite REASON` when recording the verdict.
`blackbox coverage [FEATURE]` names the routes that are unproven, stale or
unreachable. Coverage for older proof requires a recorded entry point.
Unstructured descriptions stay in the recipe.

Use `## User outcome` for one sentence describing the result someone should
experience. List stable check keys under `## Outcome checks` and attach them
to steps with `--check ID`. A live claim requires a pass for every declared
outcome check. Record the test context when starting the run with
`--environment local|staging|prod --data real|seed|fixture`. Name any mocked
boundaries with `--mocked payments,mail`.

Use the same `--recipe` key and increment `--attempt` when retrying a step.
If the expected result changed since a failed attempt, Blackbox records both
expectations. After an authorized human accepts the change, record that with
`blackbox accept-check --step N --by REVIEWER` and retry the verdict. The
reviewer field records the supplied name.

Library producers can queue typed recording entries with `EvidenceWriter`.
Call `await writer.close()` before sealing. Queue or capture overflow marks
the run incomplete. Keep secrets out of step descriptions and opt-in
attachments. `blackbox exec` records the exit and duration. Use
`--record-args` to record an exact command with reviewed arguments, or
`--transcript-timing` for an asciicast v3 timing record with empty output
payloads.

The default capture level records events and samples. Use
`--capture frames` for browser checkpoints and the frame ring, and
`--capture verdict` for catalog-only runs. Explicitly attached step
screenshots are also supported at the events level.

Use `startBrowserCapture({ page, capture, now })` with a Playwright page and
a `StageCapture` writing to the same queue. The `now` function returns
monotonic milliseconds since the run started. Set the active step and call
`checkpoint(stepNo, "before")` before an action and `checkpoint(stepNo)` afterward. Call `trigger()` for a
failed check or missed timing budget. After the final step, keep the page
open through `capture.pendingUntilMs` if a window is active, then await
`stop()` before closing the writer. The ring samples at most once per
second, keeps 30 seconds in memory, and saves the 10 seconds before through
5 seconds after a trigger. Browser screenshots mask form fields and nested
frames. Use a safe fixture for screenshots of apps that mirror input into
other page elements. Attach an already redacted WebM or MP4 with
`blackbox attach-video FILE [--step N]` for local playback. The app loads it
on demand. Frame replay uses the screenshots retained by the capture policy.

`captureTerminal`, `captureHttp`, and `captureDatabase` accept the same
writer as their sink. HTTP uses a caller-supplied static route template
and records status, duration and available byte counts. Database capture
compares deterministic row hashes for the supplied keys. Query browser
samples with `blackbox query PROOF --where 'frame_ms > 50' --from 1000 --to 5000`.

The schema records expiry for
events and frames, including extended retention for failed runs. The local
store does not sweep expired evidence yet. The per-device Ed25519 key is created on the
first write in `$XDG_STATE_HOME/agent-evidence/device.pem` (fallback
`~/.local/state`). Use `EVIDENCE_KEY_FILE` to select a dedicated key. A signature
identifies the sealing key and authenticates the bundle bytes. The bundle hash
identifies an imported run. The signed device sequence records store-local
order, so one key can be used to record to multiple stores.

### Proof reads over MCP

Proof and freshness results include text for chat. A host that advertises MCP
Apps can open the bundled view and read screenshots, recordings, and events
through app-only tools. Pack results use a conservative UTF-8 byte ceiling for
their text budget. Screenshots are only returned when requested. A frame
strictly above its budget is a visible issue. A sealed passing run with an
issue reads **Verified with issues**. A failed check, missing prerequisite, or
incomplete run keeps its underlying verdict.

### Share through a self-hosted hub

The hub uses one Node process, a SQLite database and a private object folder.
It listens on loopback by default. Use a private tunnel or an HTTPS reverse
proxy to reach it from another machine.

Create an owner-only JSON file containing an array of project credentials.
Each credential has `token`, `organization`, `project`, and `access` fields.
Generate a distinct random token for each reader or publisher. Set `access`
to `read`, `write`, or `read-write`. Keep a client's token in a separate
owner-only file containing just that token. `--token-file` or
`EVIDENCE_TOKEN_FILE` selects this file.

```sh
blackbox hub serve --store /path/to/hub --tokens-file /private/path/hub-tokens.json --port 8811

blackbox remote add team http://127.0.0.1:8811
blackbox publish smoke --dry-run
blackbox publish smoke --token-file /private/path/publisher.token

# Run these commands in a separate store with a read token.
blackbox remote add team http://127.0.0.1:8811 --store /path/to/replica
blackbox pull --watch --store /path/to/replica --token-file /private/path/reader.token
blackbox status 'composer#send-follow-up' --store /path/to/replica --remote team
```

`publish` prints a scrub report before uploading. The default shares the
catalog, step labels and measurements. Instance identifiers are pseudonymized.
Use `--level events` to share scrubbed events and samples. `--level frames
--allow-raw-frames` explicitly includes kept images and timing-only terminal
recordings. Review that tier before sharing, since the scrubber cannot inspect
image pixels or embedded image metadata. `publish --all` sends each sealed
run. A retried publication resumes its missing bytes and returns the original
receipt. A published bundle retains its first publication level.

An initial pull saves the latest proof per feature. Subsequent pulls advance
the local cursor. `status` reads the replica offline. `show PROOF --remote
team` lists the attachment digests. Use `blackbox fetch HASH FILE` with the
replica and read token to retrieve an attachment. Later reads use the local
cache. `blackbox note add FILE` accepts a JSON note with `noteId`, `target` and
`change`. The hub orders notes by acceptance.

Run `pnpm test` for the library and stdio integration tests. To test the
upstream feature-map corpora, set `VERIFY_MAP` to the verification skill
feature directory and `PSTACK_MAP` to pstack's example feature-map directory.
