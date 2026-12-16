# M6 — Profiles and evaluation

Evidence: [release acceptance](../../testing/release-026-readiness.md).

Source: [design](design.md), D1–D6. Entry: Current commands, config and execution contract. Outcome: tested local commit(s) on the release branch with no unowned edits.
Use a fresh worktree per writer, with the pinned lockfile. Before each task confirm the symbols in the current source. Use `git diff --name-only 04a24b09` and local callers if GitNexus lacks this branch or symbol. No archfit config: enforce Biome import boundaries and behavior tests. Do not lower thresholds, publish, read auth storage, or write to main.

### Task 1: Evidence tools

Scope: extensions/{evidence,test} and adjacent tests or tools. Impact: `gitnexus impact normalizeConfig`.

- [x] Provide offline import, coverage, dry-run and opt-in bounded local probes; validate invalid input and no network by default. Exercise multilingual classifier corpus.
- [x] Verify: `npm test -- evidence classifier`. Record the tested commit, results and any limitations.

### Task 2: Profiles

Scope: extensions/{activity-presets,documentation} and adjacent tests or tools. Impact: `gitnexus impact normalizeConfig`.

- [x] Ship verified opt-in Codex, Anthropic, mixed and alternative model profiles and registry classifier examples. Test loading, availability boundaries and incompatible histories.
- [x] Verify: `npm test -- documentation activity-presets`. Record the tested commit, results and any limitations.

### Task 3: User guide

Scope: extensions/{documentation,decision-matrix} and adjacent tests or tools. Impact: `gitnexus impact registerCommands`.

- [x] Update README, guides, architecture and evaluation with exact commands, privacy, estimates, data limits, migration, reset and rollback. Regenerate matrix via its test only.
- [x] Verify: `npm test -- documentation decision-matrix`. Record the tested commit, results and any limitations.

### Task 4: Final verification and documentation

- [x] Run `npm run check` and `git diff --check` on integrated edits. Inspect `gitnexus detect-changes --scope compare --base-ref 04a24b09` or the local fallback above.
- [x] Record verified behavior and remaining risks for M6 documentation and the next integration checkpoint. Confirm D1 and D4 constraints, then review boundary changes against the accepted contracts.

Acceptance: each task has reproducible evidence; a failed or unavailable check is not a pass. Manual gate: integrator checks branch ownership, test results and contract deviations before dependent work. Rollback: use the last accepted checkpoint; keep partial work isolated. Re-review any changed safety boundary.
