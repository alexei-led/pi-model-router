# M2 — Cache, billing and evidence

Evidence: [release acceptance](../../testing/release-026-readiness.md).

Source: [design](design.md), D1–D6. Entry: D2/D3 contract and provider identity defined. Outcome: tested local commit(s) on the release branch with no unowned edits.
Use a fresh worktree per writer, with the pinned lockfile. Before each task confirm the symbols in the current source. Use `git diff --name-only 04a24b09` and local callers if GitNexus lacks this branch or symbol. No archfit config: enforce Biome import boundaries and behavior tests. Do not lower thresholds, publish, read auth storage, or write to main.

### Task 1: Pricing and movement

Scope: extensions/{economics,switch-policy} and adjacent tests or tools. Impact: `gitnexus impact evaluateSwitch`.

- [x] Unify Pi pricing, exact tiers, cache modes, bounds, effort scale, return penalty and payback. Check cold vs warm Sol→Terra and missing data.
- [x] Verify: `npm test -- economics switch-policy runtime-pricing`. Record the tested commit, results and any limitations.

### Task 2: Learning

Scope: extensions/{economics/cache} and adjacent tests or tools. Impact: `gitnexus impact observeGeneration`.

- [x] Implement bounded scoped observations, TTL/away buckets, decay and reset. Verify no shared warmth after branch cuts or substitutions.
- [x] Verify: `npm test -- cache`. Record the tested commit, results and any limitations.

### Task 3: Capability evidence

Scope: extensions/{evidence,engine} and adjacent tests or tools. Impact: `gitnexus impact RoutePlan`.

- [x] Implement exact activity/effort evidence precedence, provenance, freshness/coverage, and unknown handling. Include audited data only, no network.
- [x] Verify: `npm test -- evidence engine`. Record the tested commit, results and any limitations.

### Task 4: Final verification and documentation

- [x] Run `npm run check` and `git diff --check` on integrated edits. Inspect `gitnexus detect-changes --scope compare --base-ref 04a24b09` or the local fallback above.
- [x] Record verified behavior and remaining risks for M6 documentation and the next integration checkpoint. Confirm D1 and D4 constraints, then review boundary changes against the accepted contracts.

Acceptance: each task has reproducible evidence; a failed or unavailable check is not a pass. Manual gate: integrator checks branch ownership, test results and contract deviations before dependent work. Rollback: use the last accepted checkpoint; keep partial work isolated. Re-review any changed safety boundary.
