---
name: evidence-record
description: Record and seal an authorized feature verification run from a local coding harness with shell access and the evidence CLI.
---

Use this skill in a coding harness with an authorized local shell and write access to the target evidence store. Use the installed `evidence` executable or run the prepared plugin's `server/dist/cli.js` with Node. Confirm the repository, feature key, and recipe before recording. Use the repository's existing verification harness and capture only approved evidence.

1. Point the CLI at the intended repository with `--root`. Sync its feature recipes with `evidence map sync DIRECTORY` if needed.
2. Run the harness's doctor, then start a run with `evidence run start --run ID --doctor FILE` using the actual doctor output.
3. For each driven recipe step, use `evidence step begin --run ID --feature FEATURE --recipe STEP --surface SURFACE --intent TEXT --action TEXT --expect TEXT`. Use the harness's captures or `evidence exec --run ID -- COMMAND` for an authorized terminal check. Record the observed result with `evidence observe --run ID --got TEXT --result pass|fail|skip`.
4. Record the supported verdict with `evidence verdict STATE --run ID --feature FEATURE`. Use `verified-live` only for a run that actually drove and observed the feature. Include the unmet prerequisite when blocked.
5. Seal with `evidence seal --run ID` and read back `evidence status FEATURE`. Report the sealed verdict and build.
