# 0.26.0 release candidate — 2026-12-16

Local acceptance at `3a94d4f0` (base `04a24b09`), before this documentation-only handoff. No tag, npm publication, remote CI or cloud account test. The [release guide](../release-guide.md) still applies.

## Milestones and checks

The [design](../plans/router-0.26/design.md) describes the target, not a compatibility guarantee. The full integrated suite includes the focused test groups listed in the milestone plans. GitNexus had no repository entry; local callers and Git diffs supplied the impact checks.

| Milestone | Checkpoint | Evidence |
| --- | --- | --- |
| M0 | `cd318814` | Frozen baseline: 1,320 tests. Added a static policy dependency check, not an I/O sandbox. |
| M1–M2 | `597dcad5` | 1,563 tests for the integrated config, privacy, provider, price, learning and policy layers. |
| M3 | `c78b354e` | 1,614 tests including host loops. Two review regressions reproduced and fixed by `b3928f16`. |
| M4 | `90b7a532` | 1,726 tests. [Offline replay](router-replay.md) measures a single selection under recorded inputs, not an independent session. |
| M5 | `9073e9c4` | 1,786 tests. Later fixed a stale strip on tree navigation in `31aa0dcd`. |
| M6 | `13c20b78` | Examples, guides, matrix and ISO evidence checks, [offline evaluation](evaluation-026/README.md). Ratings in examples are illustrative. |
| M7 | `3a94d4f0` | 2,043 tests in 69 files. Coverage: 96.09% statements, 92.81% branches, 97.58% functions, 97.25% lines. |

On Node 26.13.1 with npm 12.2.3, the publication dry run invoked Biome, strict TypeScript, Vitest with V8 coverage, production Knip and the package dry run. The archive listed 59 files (199.0 kB). The project dependency audit returned zero vulnerabilities after updating development overrides. This does not audit a separately installed Pi.

- [SDK checks](sdk-026.md): Pi 1.1.0, 1.5.2 and 1.10.0 each loaded the checkout and changed engines in RPC mode. The installed classifier catalog smoke also passed. Native overflow compaction and retry were exercised in the 1.5.2 SDK fixture, not on every host version.
- [Interactive terminal](terminal-026/README.md): repeated on the final code using Pi 1.10.0 with two local fixture providers, including all five tabs at 32 and 120 columns, tool continuations, interruption, tree navigation and reload.
- [Real local inference](live-026.md): repeated the marker task on the final code with the corrected micro/off cell. Pi in agterm called the read tool, returned the marker and showed Auto medium/low followed by reuse. Two generation decisions, one separate Clef Flash review. Both exported steps matched offline replay. The temporary sandbox and trace were removed.

## Review boundaries

RevMux first reviewed the full release at `13c20b78` and `5512ac4b`. It checked cumulative follow-up changes from `5512ac4b` at `aa811c9a` and `71858b2a`. All expected reviewers reported. The last round had no new major findings, but flagged two major cases already present at the loop base and one minor compaction case. The final three fixes have regression coverage, not another RevMux verdict:

- `c57f1328`: a review of the incumbent cell cannot restore a removed retry target.
- `746f15e4`: an exhausted pre-output request under superseded policy cannot invite a host retry.
- `f3ac5851`: the original control can survive a verified Pi overflow retry. It requires a matching native omission, compaction events and current identity. Without that evidence the router does not infer a retry from old text.

These tests establish local behavior, not provider access, classifier accuracy, real savings, cache hits or quota resets. Table remains the default. No benchmark scores ship as default model ratings. Capability ranking needs operator declarations or imported evidence; no cross-session cache warmth is restored.
