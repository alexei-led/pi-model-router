# M7 — Release candidate

Evidence: [release acceptance](../../testing/release-026-readiness.md).

Source: [design](design.md), D1–D6. Entry: M0–M6 integrated at a pinned commit. Outcome: tested local commit(s) on the release branch with no unowned edits.
Use a fresh worktree per writer, with the pinned lockfile. Before each task confirm the symbols in the current source. Use `git diff --name-only 04a24b09` and local callers if GitNexus lacks this branch or symbol. No archfit config: enforce Biome import boundaries and behavior tests. Do not lower thresholds, publish, read auth storage, or write to main.

### Task 1: Release gates

Scope: extensions/{package,documentation} and adjacent tests or tools. Impact: `gitnexus impact startRouterProviderStream`.

- [x] Prepare 0.26.0 manifest, lock and changelog. Run check, coverage, unused, pack dry-run, audit and isolated SDK tests on minimum, lock and installed versions. Record dependency gaps.
- [x] Verify: `npm run check && npm run test:coverage && npm run check:unused && npm run pack:dry`. Record the tested commit, results and any limitations.

### Task 2: Terminal acceptance

Scope: extensions/{ui,provider} and adjacent tests or tools. Impact: `gitnexus impact registerCommands`.

- [x] Exercise the checkout in isolated real Pi terminal sessions: Table/Shadow/Auto, two providers, tool loop, overrides, reload, interruption, and narrow/wide views. Separate controlled fixture transport from actual provider smoke.
- [x] Verify: `PI_TEST_BINARY=$(command -v pi) npm run test:classifier-catalog`. Record the tested commit, results and any limitations.

### Task 3: Independent review

Scope: extensions/{provider-request,engine} and adjacent tests or tools. Impact: `gitnexus impact prepareRouterRequest`.

- [x] Pin the integrated range, run RevMux, inspect degraded sources, independently reproduce material findings and resolve with regression tests. Verify changes against review base.
- [x] Verify: `git diff --check 04a24b09...HEAD`. Record the tested commit, results and any limitations.

### Task 4: Final verification and documentation

- [x] Run `npm run check` and `git diff --check` on integrated edits. Inspect `gitnexus detect-changes --scope compare --base-ref 04a24b09` or the local fallback above.
- [x] Record verified behavior and remaining risks in the release handoff. Confirm D1 and D4 constraints, then review boundary changes against the accepted contracts.

Acceptance: each task has reproducible evidence; a failed or unavailable check is not a pass. Manual gate: supervisor inspects terminal evidence and RevMux findings before release sign-off. Rollback: use the last accepted checkpoint; keep partial work isolated. Re-review any changed safety boundary.
