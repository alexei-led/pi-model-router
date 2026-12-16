# M5 — Commands and terminal UI

Evidence: [release acceptance](../../testing/release-026-readiness.md).

Source: [design](design.md), D1–D6. Entry: D5 snapshots and engine session contract available. Outcome: tested local commit(s) on the release branch with no unowned edits.
Use a fresh worktree per writer, with the pinned lockfile. Before each task confirm the symbols in the current source. Use `git diff --name-only 04a24b09` and local callers if GitNexus lacks this branch or symbol. No archfit config: enforce Biome import boundaries and behavior tests. Do not lower thresholds, publish, read auth storage, or write to main.

### Task 1: Shared controls

Scope: extensions/{commands,index,ui/runtime} and adjacent tests or tools. Impact: `gitnexus impact registerCommands`.

- [x] Expose engine, decisions, candidates, cache, holds, evidence, replay export, one-turn effort controls and reset. Test queued controls, invalid inputs and branch changes.
- [x] Verify: `npm test -- commands ui/runtime`. Record the tested commit, results and any limitations.

### Task 2: Now and Routes

Scope: extensions/{ui/inspector,ui/preview,ui/presentation} and adjacent tests or tools. Impact: `gitnexus impact buildRouteMatrix`.

- [x] Render proposed vs served, candidate inspection, effective routes and metadata. Preserve existing editor and keyboard navigation with narrow layout tests.
- [x] Verify: `npm test -- ui`. Record the tested commit, results and any limitations.

### Task 3: Classifier, Usage and Settings

Scope: extensions/{ui,ui/controls,ui/format} and adjacent tests or tools. Impact: `gitnexus impact createRouterUIRuntime`.

- [x] Connect D5 metrics, config sources, engine and controls. Keep adapters memory-only and use format helpers. Exercise narrow layouts and missing history.
- [x] Verify: `npm test -- ui`. Record the tested commit, results and any limitations.

### Task 4: Final verification and documentation

- [x] Run `npm run check` and `git diff --check` on integrated edits. Inspect `gitnexus detect-changes --scope compare --base-ref 04a24b09` or the local fallback above.
- [x] Record verified behavior and remaining risks for M6 documentation and the next integration checkpoint. Confirm D1 and D4 constraints, then review boundary changes against the accepted contracts.

Acceptance: each task has reproducible evidence; a failed or unavailable check is not a pass. Manual gate: integrator checks branch ownership, test results and contract deviations before dependent work. Rollback: use the last accepted checkpoint; keep partial work isolated. Re-review any changed safety boundary.
