# M0 — Contracts and baseline

Evidence: [release acceptance](../../testing/release-026-readiness.md).

Source: [design](design.md), D1–D6. Entry: Base v0.25.0, clean integration worktree. Outcome: tested local commit(s) on the release branch with no unowned edits.
Use a fresh worktree per writer, with the pinned lockfile. Before each task confirm the symbols in the current source. Use `git diff --name-only 04a24b09` and local callers if GitNexus lacks this branch or symbol. No archfit config: enforce Biome import boundaries and behavior tests. Do not lower thresholds, publish, read auth storage, or write to main.

### Task 1: Lock behavior

Scope: extensions/{routing,provider-request,provider-turns} and adjacent tests or tools. Impact: `gitnexus impact buildRouteMatrix`.

- [x] Run frozen install, check and baseline; preserve fixtures for eligibility, continuation, pins and failure recovery.
- [x] Verify: `npm test`. Record the tested commit, results and any limitations.

### Task 2: Freeze inputs

Scope: extensions/{types,config} and adjacent tests or tools. Impact: `gitnexus impact RouterProfile`.

- [x] Define optional engine, capability, billing, cache, stability and reported outcome fields. Keep all previous valid literals type-safe.
- [x] Verify: `npm run check`. Record the tested commit, results and any limitations.

### Task 3: Enforce boundaries

Scope: extensions/{provider-request,engine,ui} and adjacent tests or tools. Impact: `gitnexus impact prepareRouterRequest`.

- [x] Add a structural fitness test prohibiting policy dependencies on transport, process, credentials, UI and unbounded IO. Record module ownership.
- [x] Verify: `npm test -- architecture`. Record the tested commit, results and any limitations.

### Task 4: Final verification and documentation

- [x] Run `npm run check` and `git diff --check` on integrated edits. Inspect `gitnexus detect-changes --scope compare --base-ref 04a24b09` or the local fallback above.
- [x] Record verified behavior and remaining risks for M6 documentation and the next integration checkpoint. Confirm D1 and D4 constraints, then review boundary changes against the accepted contracts.

Acceptance: each task has reproducible evidence; a failed or unavailable check is not a pass. Manual gate: integrator checks branch ownership, test results and contract deviations before dependent work. Rollback: use the last accepted checkpoint; keep partial work isolated. Re-review any changed safety boundary.
