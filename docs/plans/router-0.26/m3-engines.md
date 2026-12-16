# M3 — Selection and integration

Evidence: [release acceptance](../../testing/release-026-readiness.md).

Source: [design](design.md), D1–D6. Entry: M1 and M2 contracts implemented and integrated. Outcome: tested local commit(s) on the release branch with no unowned edits.
Use a fresh worktree per writer, with the pinned lockfile. Before each task confirm the symbols in the current source. Use `git diff --name-only 04a24b09` and local callers if GitNexus lacks this branch or symbol. No archfit config: enforce Biome import boundaries and behavior tests. Do not lower thresholds, publish, read auth storage, or write to main.

### Task 1: Pure selection

Scope: extensions/{engine,routing} and adjacent tests or tools. Impact: `gitnexus impact selectBaselinePlan`.

- [x] Implement Table/Shadow/Auto over available cells, deterministic ties, votes, dwell, recovery-only and credits constraints. Test unknown ratings, stale progress and shadow after gates.
- [x] Verify: `npm test -- engine routing`. Record the tested commit, results and any limitations.

### Task 2: Bind to Pi

Scope: extensions/{provider-request,provider-turns,provider-runtime,provider-generation} and adjacent tests or tools. Impact: `gitnexus impact prepareRouterRequest`.

- [x] Wire observed cache and held models, advisor failure isolation, history protection, decision stamp, matched successful updates and dispatch revalidation. Test cancellation, stale review, no extra Shadow call and fallback identity.
- [x] Verify: `npm test -- provider adaptive-host session-isolation`. Record the tested commit, results and any limitations.

### Task 3: Compatibility

Scope: extensions/{provider,index,state} and adjacent tests or tools. Impact: `gitnexus impact registerRouterProvider`.

- [x] Prove default equivalence with golden scenarios, reload, old sessions, invalid continuation, effort and budget precedence, reversible engine changes.
- [x] Verify: `npm run test:host`. Record the tested commit, results and any limitations.

### Task 4: Final verification and documentation

- [x] Run `npm run check` and `git diff --check` on integrated edits. Inspect `gitnexus detect-changes --scope compare --base-ref 04a24b09` or the local fallback above.
- [x] Record verified behavior and remaining risks for M6 documentation and the next integration checkpoint. Confirm D1 and D4 constraints, then review boundary changes against the accepted contracts.

Acceptance: each task has reproducible evidence; a failed or unavailable check is not a pass. Manual gate: integrator checks branch ownership, test results and contract deviations before dependent work. Rollback: use the last accepted checkpoint; keep partial work isolated. Re-review any changed safety boundary.
