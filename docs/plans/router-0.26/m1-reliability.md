# M1 — Trust boundaries

Evidence: [release acceptance](../../testing/release-026-readiness.md).

Source: [design](design.md), D1–D6. Entry: D1 and D4 types frozen. Outcome: tested local commit(s) on the release branch with no unowned edits.
Use a fresh worktree per writer, with the pinned lockfile. Before each task confirm the symbols in the current source. Use `git diff --name-only 04a24b09` and local callers if GitNexus lacks this branch or symbol. No archfit config: enforce Biome import boundaries and behavior tests. Do not lower thresholds, publish, read auth storage, or write to main.

### Task 1: Privacy and outage

Scope: extensions/{classifier,choice,context} and adjacent tests or tools. Impact: `gitnexus impact runClassifierDetailed`.

- [x] Mask secrets before sending any classifier context; test clipped keys, anchors, nested history, successful and failed tool results. Add runtime-scoped failure cooldown and recovery without cross-owner state.
- [x] Verify: `npm test -- classifier`. Record the tested commit, results and any limitations.

### Task 2: Provider outcomes

Scope: extensions/{provider-generation,provider-failover} and adjacent tests or tools. Impact: `gitnexus impact runGenerationAttempts`.

- [x] Distinguish substitutions, preserve cost and disable unsafe attribution. Add scoped backoff and holds with fake clocks, failed attempts, abort and no replay after content.
- [x] Verify: `npm test -- provider-generation provider-failover provider.test`. Record the tested commit, results and any limitations.

### Task 3: Configuration

Scope: extensions/{config,config-modes} and adjacent tests or tools. Impact: `gitnexus impact normalizeConfig`.

- [x] Validate D1–D4 metadata at user boundary. Test duplicate alias conflicts and untrusted project overrides, malformed input, value-free diagnostics and old profiles.
- [x] Verify: `npm test -- config`. Record the tested commit, results and any limitations.

### Task 4: Final verification and documentation

- [x] Run `npm run check` and `git diff --check` on integrated edits. Inspect `gitnexus detect-changes --scope compare --base-ref 04a24b09` or the local fallback above.
- [x] Record verified behavior and remaining risks for M6 documentation and the next integration checkpoint. Confirm D1 and D4 constraints, then review boundary changes against the accepted contracts.

Acceptance: each task has reproducible evidence; a failed or unavailable check is not a pass. Manual gate: integrator checks branch ownership, test results and contract deviations before dependent work. Rollback: use the last accepted checkpoint; keep partial work isolated. Re-review any changed safety boundary.
