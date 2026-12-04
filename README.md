# <img src="assets/flight-case.svg" width="32" height="32" alt=""> Blackbox

Record feature verification in a local SQLite catalog. A sealed run has a
SHA-256 bundle ID, an Ed25519 signature, and content-addressed screenshots.
Read the same proof from the CLI or an MCP stdio client. Recording and
reading local evidence work without an account or a network connection.

## Install

Use Node 22.19 or newer and pnpm 9.15.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --help
```

The local package exposes `blackbox` and keeps `evidence` as an alias for this release. The npm scope is pending. Existing `.evidence` stores and MCP configurations continue to work. Use
`node /absolute/path/to/blackbox/dist/cli.js` from a source checkout.

## Record and read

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
`checkpoint(stepNo)` at each labelled boundary. Call `trigger()` for a
failed check or missed timing budget. After the final step, keep the page
open through `capture.pendingUntilMs` if a window is active, then await
`stop()` before closing the writer. The ring samples at most once per
second, keeps 30 seconds in memory, and saves the 10 seconds before through
5 seconds after a trigger. Browser screenshots mask form fields and nested
frames. Use a safe fixture for screenshots of apps that mirror input into
other page elements.

`captureTerminal`, `captureHttp`, and `captureDatabase` accept the same
writer as their sink. HTTP uses a caller-supplied static route template
and records status, duration and available byte counts. Database capture
compares deterministic row hashes for the supplied keys. Query browser
samples with `blackbox query PROOF --where 'frame_ms > 50' --from 1000 --to 5000`.

The schema records expiry for
events and frames, including extended retention for failed runs. Stage 1
does not sweep expired evidence. The per-device Ed25519 key is created on the
first write in `$XDG_STATE_HOME/agent-evidence/device.pem` (fallback
`~/.local/state`). Use `EVIDENCE_KEY_FILE` to select a dedicated key. A signature
identifies the sealing key and authenticates the bundle bytes. The bundle hash
identifies an imported run. The signed device sequence records store-local
order, so one key can be used to record to multiple stores.

## Local MCP

Use absolute paths for desktop app configuration.

```json
{
  "mcpServers": {
    "agent-evidence": {
      "command": "/path/to/node",
      "args": ["/path/to/blackbox/dist/cli.js", "serve", "--stdio",
               "--root", "/path/to/repository", "--store", "/path/to/.evidence"]
    }
  }
}
```

To use Streamable HTTP, run `blackbox serve --http --port 8810` and point
the client at `http://127.0.0.1:8810/mcp`. Omitting the port chooses an
available one and prints the URL. Both transports open the catalog read-only.

Every tool returns standalone text. Proof, timeline and freshness results
also carry versioned view models. MCP Apps hosts render proof and freshness
views from the bundled HTML and request frames through an app-only tool.
Pack results use a conservative UTF-8 byte ceiling for their text budget.
Screenshots are only returned when requested.

## Share through a self-hosted hub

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
