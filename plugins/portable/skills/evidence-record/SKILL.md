---
name: evidence-record
description: Record and seal a Blackbox verification run from a shell.
---

Use the target repo and its actual verification harness. Sync missing recipes with `blackbox map sync DIR`. Set `EVIDENCE_RUN` to a unique run ID.

1. `blackbox run start --doctor STAMP.json`
2. `blackbox step begin --feature FEATURE --surface SURFACE --intent TEXT --expect TEXT`
3. Drive the step. For terminal checks use `blackbox exec -- COMMAND`.
4. `blackbox observe --got TEXT --result pass|fail|skip`
5. `blackbox verdict STATE --feature FEATURE`. Use `verified-live` for observed passes. For blocked checks add `--prerequisite TEXT`.
6. `blackbox seal --compact`; `blackbox show FEATURE --compact`; `blackbox verify RUN --compact`.

Use `--json` for full metadata. Report the outcome and issues.
