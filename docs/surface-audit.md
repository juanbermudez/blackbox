# Blackbox surface audit

The audit compares the first public release with the current one. It covers the deliverables people see, the agent contracts that drive them, and the limits of the existing host integrations.

| Surface | Original problem | Current behavior |
| --- | --- | --- |
| MCP Apps proof card | Commit SHA, dirty and sealed flags, and number of retained frames occupied the first view. A 184 ms frame under a 50 ms budget policy still had a green verified badge. Failed steps and the location of the slowdown were hidden behind navigation. | A plain-language verdict and the first two issues lead. The issue names its step and how far it exceeded the budget. **See issue proof** opens the chart at the recorded moment. |
| MCP Apps timeline and media | Frame counts, storage size, screenshot digest, host load, swap and repeated “untrusted recorded content” surrounded the proof. The chart and screenshot were separate from the first visible indication of a problem. There was no playback, comparison, or history navigation. | The issue list sits above the chart. Selecting an issue focuses its time and requests the closest screenshot within its recorded step. Approximate screenshots show the time offset. Proof media follows the chart and supports screenshots, saved-frame replay, attached video, and comparisons. Session dates and verdicts end the view. |
| Steps | Raw surface names and a trust banner competed with the observations. Timing displayed as a number without saying if it failed the budget. | Steps say what was expected, what happened, and whether the frame was over budget. **See step proof** opens the screenshot. An expectation change appears with the previous and new text and review state. |
| Events | Raw event enum names, a captured-data trust banner, and capture source labels made the list harder to scan. | Events use readable labels and elapsed time. Captured text remains escaped and length-limited. Agent queries retain the untrusted data marker. |
| Freshness | Build hashes and long changed-path lists distracted from failed or stale features. | Feature states use plain words. The view shows why a feature needs a recheck, the changed-file count, or the missing prerequisite. Agent detail retains exact paths and build IDs. |
| Claude Code mod | Commit and dirty strings, raw verdict values, frame counts, bytes, machine load and sample counts appeared inline and in the pane. | Verdict, failure location, overage, and test context lead. The pane adds a selected timing mark, observations and session dates. The documented mod primitives provide text and charts. Interactive media is available in MCP Apps. |
| Chat text fallback | Long host boilerplate led, followed by IDs, commits, machine JSON, capture counts and exact action strings. The user had to infer the issue from the numbers. | Verdict, issue details, and the observed outcome come first. A short final line describes the available presentation. For proof calls, agents can request `detail:true`. |
| HTML and PR comments | The MCP resource was the library's only HTML proof view. CI called the hosted PR-comment endpoint using a receipt. The endpoint's renderer lives outside the library. | `blackbox report PROOF` generates standalone HTML with the issue and local screenshot. `--format md` generates PR-ready Markdown and supports `--proof-url` for a direct link. The hosted endpoint keeps its existing delivery contract. |
| Human CLI | Status and show printed raw IDs and integrity data. Mutation receipts were opaque hashes. Failures used the legacy `evidence:` prefix and often lacked a recovery command. | Status, show, report, and routine receipts use plain words. `--json` gives full data and `--compact` returns small structured results. Errors use the Blackbox name and include a fix. Query, pack, and export are technical commands. |
| Tool list and skills | Long tool descriptions, duplicate JSON and prose, and repetitive flags increased agent context and output. | MCP names stay stable for existing hosts. Descriptions are shorter, proof reads default to summaries on text-only hosts, and the skills give one short workflow. View-only media tools are hidden from the model. |

## Verdict and coverage rules

- A frame exactly at budget passes the timing check. A frame above budget creates a warning. Blackbox reports the highest breaching frame per step, or one run-level warning for unattributed samples. Over-budget named timing measurements and recorded console errors also appear as issues.
- A sealed functional pass with any recorded issue reads **Verified with issues**. A functional failure, missing prerequisite, or incomplete recording keeps its own wording. The signed verdict enum stays stable.
- A retry whose expected result differs from the most recent recorded failure under the same recipe key requires an acceptance record. Blackbox flags any change in wording because it cannot infer which wording is weaker. The local `--by` field records the supplied reviewer name. It does not authenticate the reviewer's identity.
- A feature's route coverage uses the current map and the latest sealed evidence attributed to each route. A route passes only when its recorded steps passed. Stale routes stay visible. Routes from older sessions without attribution need a new recording.
- The verdict records the passing end-state checks by ID. A live verdict requires every check declared in the recipe to pass. The user outcome is shown when those checks proved it.

## Agent token measurement

Three fresh, identical one-step fixtures were recorded against the baseline
and the revised CLI. The table shows median tokens counted with
`o200k_base` in tiktoken 0.12.0. The MCP measurements include the JSON tool
list or result returned by a text-only client. The CLI counts exclude setup,
transport envelopes and Node startup warnings. The old integrity check was
an export followed by an import that verified the signature, manifest, event
chain and attachment digests. The revised loop uses `blackbox verify` to check
those same properties in place. Its input count includes setting compact mode.

| Surface | Before | After | Delta |
| --- | ---: | ---: | ---: |
| Model-visible MCP tool list | 974 | 913 | −61 |
| CLI loop commands | 99 | 93 | −6 |
| CLI loop results | 231 | 111 | −120 |
| CLI loop total | 330 | 204 | −126 |
| MCP status result | 232 | 69 | −163 |
| MCP show result | 411 | 82 | −329 |
| Two portable skills | 508 | 330 | −178 |
| Installed host skill | 477 | 254 | −223 |

Build both checkouts and run
`node scripts/measure-agent-surface.mjs /path/to/baseline` to capture the
inputs and outputs for counting. UUIDs and hashes vary across runs.

## Publication scope

The npm package stages the compiled CLI, library, MCP HTML resource and badge, SQLite schema, README and license. It carries the Geist license inside the MCP resource. The bare npm name `blackbox` is held by another package, so the candidate is `@juanbermudez/blackbox`. Scope ownership and npm publish credentials remain release decisions.

A sanitized public source update includes the CLI, MCP and sync library, host install adapters and their skills, desktop wrappers, schema migrations, UI and vendor licenses, and synthetic tests and tooling. Keep verification databases, key files, recordings, local receipts, test-host configuration and generated packages out of the public source tree. The repository's reusable and dispatch GitHub Actions workflows publish signed CI proof. The hosted comment renderer is a separate deployment.
