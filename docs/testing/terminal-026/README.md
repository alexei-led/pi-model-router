# 0.26 interactive terminal acceptance

**Tested checkout:** `16a69f3d9846518a02e7d92d57b58af8adcb8c11` with installed Pi **1.10.0**, tmux **3.8a** and Node **26.13.1**. Real fullscreen Pi, synthetic in-process providers. **One failed check:** after `/tree`, the router strip kept the abandoned branch's route. The inspector, retained history and next generation used the selected branch.

## Reproduce

From this checkout with its locked dependencies already present, using trusted local executables:

```sh
env -i PI_TEST_BINARY="$(command -v pi)" TMUX_BINARY="$(command -v tmux)" \
  "$(command -v node)" docs/testing/terminal-026/run.mjs
```

[run.mjs](run.mjs) creates a private temporary project, home, agent directory, session directory and tmux socket directory. Every tmux call uses the same run-specific `-L` name and no user configuration. The runner sends keys only to its detached pane, reads the rendered screen with bounded waits and removes its own session and sandbox on exit. It does not attach to another terminal, install anything or save screen captures.

Pi gets an allowlisted environment (no inherited `AGTERM`, `TMUX` or provider settings), offline mode, telemetry off, project trust off, no discovery of extensions, MCP, skills, context files, templates or themes. The only explicit extensions are [fixture.ts](fixture.ts) and this checkout's [router](../../../extensions/index.ts). `local_echo` is the only enabled tool; it returns a constant. No external model, account or network is needed. Pi warned about missing optional search utilities and skipped downloading them offline.

The sandbox selects `router/probe` and approves only `local-judge/choice`, which always chooses medium. Atlas is rated 2 at medium; Birch is rated 3 at low with lower synthetic prices. This makes Auto differ from Table without changing decision thresholds. `G`, `C` and `T` in fixture output count generation calls, classifications and tool executions since extension startup. They are independent of the router's own diagnostics.

## Observations

| Check                         | Evidence from the TUI                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default Table → Shadow → Auto | Atlas medium at G1/C1. Shadow still ran Atlas medium at G2/C2; Now said it would select Birch low after gates. Auto ran Birch low at G3/C3. No extra Shadow generation or classification.                                                                                                                                                                                                                      |
| Tool continuation and review  | `/probe loop` armed exactly two echoes. Auto finished on Birch at G6/C5/T2. With `reviewEveryRequests: 2`, Decisions showed six decisions, a reuse and one selected review, not seven generations.                                                                                                                                                                                                             |
| One-shot effort               | `/router effort up` produced Atlas high at G7/C6, then Birch low at G8/C7 without requeueing. The provider change was visible in the switch trail.                                                                                                                                                                                                                                                             |
| 120×46 and 32×46              | At both measured sizes, keys 1–5 reached Now (Why and Candidates, demand 2/3), Routes (Details and Evidence, two declarations), Classifier (exact judge, seven operations), Usage (Details, Decisions and Cache) and Settings (Advanced). Tab, Enter, End and Escape reached wrapped content and returned from diagnostics. At 32 columns the header used a numbered tab and some action hints were truncated. |
| Reset                         | Shift-Tab twice from Settings, then Enter offered confirmation. Escape at 120 left six replay captures visible at 32. Enter again at 32 confirmed reset: zero captures, still eight decisions and one review.                                                                                                                                                                                                  |
| Interrupt                     | Escape after G9 started streaming produced `cancelled`. The next generation was G10, not a retry.                                                                                                                                                                                                                                                                                                              |
| Branch **FAIL**               | In `/tree`, filter `G2`, select the Atlas assistant, choose **No summary**. Decisions returned to two decisions and zero reviews. Now showed Atlas medium and default Table. After closing Now the above-editor strip still showed **Birch low, cancelled** for the five-second check. A new turn restored Atlas medium (G10/C9/T2). Also reproduced with a completed Birch turn rather than an interrupt.     |
| Native reload                 | Set Auto, queue effort up, then `/reload`. Engine returned to default Table, queue was empty and a new two-echo loop finished on Atlas medium at G3/C2/T2 with fresh fixture counters.                                                                                                                                                                                                                         |

The runner reports the stale strip and exits nonzero on this base **after** exercising reload. Rerun on the integrated fix; require a clean exit. The separate installed-host `test:classifier-catalog` startup check passed (one test; no inference).

This is UI and delegation evidence, not validation of live transports, provider credentials, actual served effort, billing, classifier quality or cache hits. Branch navigation here used the native tree within a single disposable session, not a separate fork. No live-provider or agterm result is claimed.
