# Offline evaluation and optional classifier probes

Use a source checkout with the locked dependencies. The tools are not installed by the router package. Run from the repository root:

```sh
tool=docs/examples/router-026/cli.ts
node_modules/.bin/jiti "$tool"
node_modules/.bin/jiti "$tool" replay
node_modules/.bin/jiti "$tool" convert < docs/testing/evaluation-026/sample.json \
  | node_modules/.bin/jiti "$tool" coverage
node_modules/.bin/jiti "$tool" coverage < docs/examples/router-026/auto-balanced.json
npm test -- evaluation-026 evidence classifier documentation activity-presets
```

The CLI is offline **even when credentials exist**. No arguments means `dry-run`: use the local Pi catalog and the disabled [classifier example](../../examples/router-026/classifiers.json) to plan eight synthetic items for Joey, without classifying. `reservedUsd` is conservative catalog arithmetic, not incurred cost. No live CLI flag, config discovery, session import, file writes or downloads. `convert` and `coverage` accept one JSON document on stdin (at most 256 KiB). Errors do not print offending values. stdout is JSON and can contain model names and your ratings: keep it local.

## Bring your own evidence

[Sample input](sample.json) demonstrates **fictional operator data**. Supply 1–256 curated rows with an exact `provider/model`, `thinking`, `score`, `source` (`user`, `local` or `benchmark`), `confidence` (0–1), a non-future `date` (UTC calendar day `YYYY-MM-DD` or ISO timestamp with `Z` or an explicit offset) and optional `outputScale` (positive, at most 100). Use only plain catalog IDs without whitespace or URLs. A score is a number from 0 to 3, or a sparse object keyed by `default`, `code`, `debug`, `explore`, `plan`, `review`, `ops` or `docs`. Zero is not unknown. Combine the activities for one model/effort in **one** observation; duplicates and invalid rows fail the entire conversion. Do not combine unrelated evidence series or invent scores from token counts.

`convert` groups the rows into a `models` fragment using generated aliases. Review and merge `evidence` into your existing exact model definitions in **user** configuration, preserving restrictions and other metadata. No file is applied automatically. `coverage` takes a `models` fragment or user config with a `models` map (up to 256 aliases). It inventories generic plus seven activities for each Pi effort per distinct model using production normalization and capability lookup. Declarations outrank private evidence, including imported benchmark rows. A sparse miss remains unknown. Counts include unsupported and unconfigured efforts; this is not a registry check or a measure of task quality. The sample has two private matches and six unknowns at low, none rated elsewhere.

For local evaluation, predefine a task set and grading rubric per activity. Compare the exact same synthetic input and tool state across targets at fixed effort; record effective effort, failures, independent grades and output lengths. Keep repetitions, dispersion and sample counts separately. Use a shared reference for relative output scales only across comparable runs with the same provenance and date; omit it otherwise. The converter does not grade or send generation requests.

## Classifier contract vs. model evaluation

`replay` passes eight [hand-authored cases](../../examples/router-026/corpus.ts) through production `runClassifierDetailed` with an in-memory scripted Pi registry, then rejects an unknown route and a malformed distribution. Cases cover six languages, a short approval with and without a goal, task replacement, tool success/failure, verification and execution. Goal and effective activity differ during verification. Labels are scripted into replies, never sent as answers in the request. Agreement here checks the fixture and parser, **not model accuracy**. No transcript, model response or provider explanation is printed.

For a separately authorized experiment only, [probeClassifier](../../examples/router-026/probe.ts) is a callable adapter, not an installed command. Call `await probeClassifier(ctx.modelRegistry, config, profileName, { approve, maxRequests, maxUsd, signal })` with a trusted Pi context, the normalized user config and active profile. First inspect the dry run. The exact canonical `approve` string must match both `advisor.model` and a profile approval. Only adding `live: true` **and** enabling the advisor allows classification. Pi owns auth and transport. Never run this with an untrusted registry or a provider that ignores Pi's abort, fetch or retry controls.

- Only the fixed synthetic corpus is sent, in order, with synthetic route IDs, four questions, text anchors and at most one synthetic tool result. No user messages, session, images or generation. Live mode uses your classifier thresholds, not the scripted answers.
- Per invocation: 1–8 sequential classification operations, no retries, at most one guarded Pi fetch per item, at most 3 seconds per item and 10 seconds overall. A shorter advisor timeout wins. Cancel via `signal`.
- Choose `0 < maxUsd <= 0.1`. Reserve the full advertised context window at Pi's flat input price **before each call**, never recycling the unused amount. Only single-request System One APIs with positive input price, zero output/cache rates and no tiers qualify. Unknown/unbounded estimates or insufficient remaining budget skip dispatch. Errors, missing reported cost or a reported overrun stop further calls. Catalog bounds assume the registered contract; they are not a provider billing guarantee. Each new invocation starts a new budget.
- Record completed sample count, skips, uncertainty and failures alongside per-case label agreement, latency and reported cost. Compare only matching cases and thresholds. A partial run is not a full result. No live evaluation was run for these examples.
