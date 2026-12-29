# Offline decision replay (format 1)

Run in a checkout with the locked development dependencies already present. The scripts use the local `jiti` loader; no Pi session, provider, key or network is needed.

```sh
node docs/testing/router-replay.mjs ./trace.json
node docs/testing/router-replay.mjs ./trace.json '{"engine":"auto","mode":"quality","policy":{"upgradeVotes":1}}'
```

Use a private local directory and a new filename for each explicit export. Do not publish real traces. The recorder keeps at most the newest 128 successful decisions in memory. `truncated` marks eviction. Empty exports, existing files and destination symlinks fail. Creation requests POSIX mode `0600`; use a trusted local filesystem and parent directory. The reader accepts regular files up to 2 MiB and 32 competing cells per decision. Format 1 also accepts an optional `fallbackIncumbent` for a validated stay on a fallback. It cannot compete in ranking. An optional `activityEligible` flag on each cell records destination-specific activity resolution, including explicit resets. Errors do not echo file contents.

The file contains closed numeric, boolean and enum facts, not raw configuration, models, prompts, identities or tool data. Prices, policy thresholds, routing patterns and intervention flags may still be sensitive. `c0`, `p0` and `m0` are local candidate, primary and physical-model-equality ordinals; **never join them across steps**. `selectedId` is the engine selection, not a provider response. A fallback, mismatch or context cut is marked separately when supplied. `matchesRecorded` compares the current baseline selector's served ID with that recorded selection. The trace is not authenticated. The 0.27 reader accepts earlier format-1
captures, but replays them through the current selector: `matchesRecorded` can
change when routing behavior changes. New captures with model ordinals and
short-scenario facts require the 0.27 reader; older readers reject those fields.
A capture with an intercom cost reference requires a reader that understands
its reference ID, input estimates and cost limit. These facts describe the
priced decision; no sender metadata or message text is in the replay.

Both columns call `selectEngineRoute` independently for each step. A hold preserves the incumbent despite a proposal. Missing `servedId` means no permitted choice, not a hold. `unknown` flags missing evidence and counts routes (including the optional fallback reference) missing ratings, billing or price inputs; zero is not a missing price. The optional JSON object overrides only `engine`, `mode`, `coldCreditCapUsd` and movement `policy` (`stability`, `minDwellRequests`, `upgradeVotes`, `downgradeVotes`, `downgradeMass`, `strongAdviceConfidence`). Other keys fail validation.

This is a **baseline-conditioned one-step comparison**. Mode changes affect selector behavior, not the recorded matrix, prior votes, dwell, Table route, effective policy patches, advice or prices. The comparison cannot recover excluded candidates, recompute earlier Table cost gates, model later consequences or measure quality, billing or savings.

## Synthetic local benchmark

```sh
node docs/testing/router-replay-benchmark.mjs
```

The fixed fixture has all four tiers × (generic plus seven activities), with shared primaries within tiers, a continuing low review route, fresh medium demand, price facts and both Shadow movement gates holding for votes. Each sample times **only** `selectEngineRoute` and capture of its snapshot. It excludes matrix construction, pricing, classification, transport, generation, file I/O and rendering. After 1,000 warmups it reports the nearest-rank p95 of 10,000 samples in milliseconds. It then encodes the retained window in memory, checks truncation and verifies baseline selection parity. There is no timing assertion in the test suite.

On macOS arm64, Node v26.13.1: p95 **0.029 ms** (target below 10 ms), 128 retained decisions, 1,059,243 encoded bytes. This measurement is local to this fixture, not an end-to-end latency guarantee.
