# Architecture

The router is a Pi extension, not a proxy or a second agent runtime.
It keeps `router/<profile>` selected while Pi delegates each request to a concrete model.

## Boundaries

```mermaid
flowchart LR
    User["User configuration"] --> Config
    Project["Project configuration"] --> Config
    subgraph Process["Pi process"]
        Config["Configuration and eligibility"] --> Router["Router policy"]
        Router --> Registry["Pi model registry"]
        Router --> State[("Session entries")]
        State --> UI["Status and commands"]
    end
    subgraph External["Advisor service · local or remote"]
        Classifier["Configured Pi classifier"]
    end
    Router <-->|"Bounded text + candidate IDs / advice"| Classifier
    Registry -->|"Generation context"| Model["Model backend · local or remote"]
    classDef policy fill:#dbeafe,stroke:#2563eb,color:#0f172a
    classDef advisor fill:#fef3c7,stroke:#b45309,color:#451a03
    classDef generation fill:#dcfce7,stroke:#15803d,color:#14532d
    classDef local fill:#f1f5f9,stroke:#64748b,color:#0f172a
    class Config,Router policy
    class Classifier advisor
    class Registry,Model generation
    class State local
    style Process fill:transparent,stroke:#64748b
    style External fill:transparent,stroke:#64748b,stroke-dasharray:5 5
```

Blue marks routing policy, amber marks advice, green marks generation, and gray marks local state or baseline.
Node labels identify each role without color.

| Owner              | Responsibility                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| Router             | Profile policy, eligible routes, advisor calls, explicit fallbacks, and diagnostics.                      |
| Pi                 | Authentication, credential-specific URLs, provider dispatch, transcript conversion, and tool permissions. |
| Structured advisor | Advice among eligible tier candidates. It cannot add models or authorize tools.                           |
| Operator           | Model configuration, provider access, and per-profile approval for external context.                      |

The router never reads private authentication storage or claims to identify the provider account behind a login.
Only a current locally prevalidated route-matrix cell can authorize generation.
Every configured classifier uses Pi's public classifier registry and authentication. The router owns bounded context selection, candidate validation, deadline policy and user/profile authorization. Project configuration cannot select a classifier or grant profile approval.

## Route selection

Configuration normalization adds [built-in activity presets](activity-routing.md) only to absent cells in recognized homogeneous profiles. Explicit cells retain generic inheritance. A built-in model change carries declared fallbacks, but not another target's capability limits. Generated target identities cannot be redirected by canonical-looking alias keys. Preset provenance is configuration/UI metadata, not additional classifier authority.

```mermaid
flowchart TD
    Start["Validate request and eligible routes"] --> Policy["Continuation, pin, budget, then candidate count"]
    Policy -->|"Local route"| Generate["Revalidate and generate through Pi"]
    Policy -->|"Advice needed"| Advisor["Configured Pi classifier"]
    Advisor -->|"Valid choice"| Switch["Engine selection and movement checks"]
    Switch -->|"Accepted"| Accepted["Selected route"]
    Accepted --> Generate
    Switch -->|"Held"| Incumbent["Eligible incumbent"]
    Incumbent --> Generate
    Advisor -->|"Initial advice unavailable"| Baseline["Eligible baseline"]
    Advisor -->|"Review unavailable"| Incumbent
    Policy -->|"No active advisor"| Baseline
    Baseline --> Generate
    classDef policy fill:#dbeafe,stroke:#2563eb,color:#0f172a
    classDef advisor fill:#fef3c7,stroke:#b45309,color:#451a03
    classDef generation fill:#dcfce7,stroke:#15803d,color:#14532d
    classDef local fill:#f1f5f9,stroke:#64748b,color:#0f172a
    class Start,Policy,Switch,Accepted policy
    class Incumbent local
    class Advisor advisor
    class Generate generation
    class Baseline local
```

A valid continuation normally reuses its actual route. Periodic background classification can recommend a current eligible cell, and a fresh result can apply on the immediately following request after engine policy. Invalid or stale advice retains the valid incumbent. For an invalid continuation, the router chooses a compatible local route without advice; it first tries the model that issued the tool calls in its recorded tier, then the eligible baseline.
A pin or budget decision still takes priority. A mid-loop switch delegates the generation context to the new target; the router cannot transfer a provider cache.
Pins and budget policy bypass advisors. One effective plan bypasses advice; a single tier with distinct activity cells can still request activity advice.
The budget is a soft generation-cost policy, not a billing cap.

Eligibility requires provider availability, input support, and at least one allowed effort level.
Local declarations can restrict registry capabilities but cannot grant capabilities.
An unsupported effort runs at the nearest allowed level, as in Pi: the next higher level, else the next lower level.
With `effortPolicy: "table"`, mapping instead rounds down only. Router diagnostics
identify the routed level, not a backend guarantee. Pi's logical footer and
assistant-message stamp need not reflect physical effort.

Unpinned selection also skips a route whose context window cannot hold the request at 90% fill.
The request size is the larger of the last valid usage plus later messages and Pi's text estimate of the whole transcript.
If no route fits, the largest windows stay eligible and truncation handles the overflow.
This is a capacity check, not a size preference: every fitting route stays a candidate.
A pin, a Google tool continuation, and explicit generation fallbacks keep their route and rely on truncation.

An eligible `baselineTier` takes priority. The remaining preference is `medium`, `high`, `low`, then `micro`.
Each eligible cell has a primary, or its first eligible fallback when the primary
is ineligible. The generic cell represents a tier when eligible; otherwise its
first eligible activity cell represents it. Off excludes activity cells. The
matrix holds frozen cell declarations and ordered prevalidated physical attempts,
not remote model references. Baseline selection is generic-first within the
budget-applicable pool. See [configuration and baseline details](user-guide.md#activity-routes).
Explicit fallback models retain their configured order. They are not extra classifier candidates.
Ordinary prompt words, language, length, and inferred task phase never select a local tier. [Explicit first-word controls](user-guide.md#adjust-one-turn-with-a-prompt-keyword) can adjust the selected route for one turn.

The routing mode is applied while the matrix is built, before advice and
baseline selection. `config.ts` attaches runtime-only `builtinModes` alternatives to default-owned
OpenAI cells. Exact homogeneous new-example generic ladders can receive them;
old/custom generic declarations are not rewritten. Each alternative is normalized
for its own exact provider/model and alias metadata, retaining only declared
fallbacks across a model change. Explicit activity/session cells do not receive
alternatives, and `activityPreset: off` disables them entirely.
`routing.ts` first validates the preferred primary against the live registry,
input, effort and context; cost model changes require positive cheaper prices.
An ineligible preference falls through to the existing transform, not an implicit
retry. `modes.ts` holds that pure legacy/custom transform: for each cell it returns
the source tier, effort and lever (`model`, `effort` or `none`). `routing.ts` checks the lever's source route for
availability and context fit, and stores the result in the plan's attempts,
`thinkingOverrides` and `mode` provenance. Pins and tier effort overrides skip the transform.
Automatic transforms leave `micro` alone. Explicit `modeRoutes` can change it,
use their own fallbacks and do not require price proof for `cost`. The table
effort policy disables the legacy transform, not explicit or built-in targets. Plan IDs contain the transformed
pairs, and the advice fence contains the mode and normalized profile, so advice
made under another mode/configuration cannot match. A plan snapshots only its
selected declaration, not unselected mode alternatives. UI cell revisions include
those alternatives so queued edits cannot reuse stale mode-target metadata. After advice, the matrix is rebuilt from the live mode, so
only the current mode's cells generate. [Mode behavior](user-guide.md#choose-a-routing-mode).

`escalation.ts` hashes a failing tool's name and normalized output. A validated cost-transformed high continuation can arm a balanced-high recovery, scoped by native branch ancestry, configuration identity and routing policy. The high cells are rebuilt before reuse/advice, and the recovery state enters the cache policy fence. Subsequent continuations retain the recovered immutable plan. Pins, manual effort, budgets and Google continuation constraints still win. This runtime-only hold is not persisted.

`escalation.ts` also handles ordinary tier escalation. A repeated
signature with a successful `edit`/`write` between, in one user turn, sets a
floor one tier above the incumbent. The floor is anchored to a hash of the
failing turn's user message (timestamp and content) and holds while that message
is in the context and no more than `escalationHoldTurns` user messages follow it,
so compaction and branch switches cannot stretch or move it. The provider turn
cache holds this state, and it is not persisted. Request preparation raises an
unpinned selection to the floor after continuation handling. A signature
escalates only once.

## Engine boundary

`provider-request.ts` uses the effective mode, engine and policy, starts one learning
observation and builds an eligible matrix. It can rebuild the matrix after
advice or on recovery. `provider-economics.ts` checks history and provider holds
for every engine. Live Auto also applies per-mode model restrictions and cold
credits eligibility to individual attempts. The adapter repeats these checks
at dispatch. Eligibility changes can invalidate the advised matrix; no cached
candidate ID bypasses current validation.

`provider-engine.ts` gives the pure selector a Table choice, the original
accepted demand, any valid continuing incumbent, and numeric or categorical
facts for at most 32 competing cells. Engineering preferences resolve per
destination tier. A validated fallback can have one extra reference for
retaining an incumbent or a Table stay, never for ranking. The selector returns opaque IDs, not models or
new plans. The adapter binds a selection back to a validated plan. A missing
permitted selection fails closed. [Ranking](user-guide.md#how-auto-ranks-routes)
uses exact effective effort and accepted activity; [movement](routing-modes.md#when-a-proposed-move-waits)
uses fresh advice and the current task only. Shadow executes Table while
calculating a separate post-check Auto choice over the same request. There
is no speculative generation, second classification or simulated history.

`provider-learning.ts` issues a request ticket. A newer request or reset
invalidates it. Native owner, branch ancestry, configuration, policy and a
context prefix digest fence reuse. Only a current successful result with
matching identity, uncut context and attributable effort can update local
estimates. An actual fallback can become the incumbent; it does not inherit
votes for the failed primary. Neither proposed nor Shadow choices are
observations of generation.

## Advisor contract

The selected Pi classifier receives bounded current text,
recent dialogue, and permitted tool evidence.
It never receives system prompts, tool definitions, thinking blocks, tool arguments, binary blocks, or raw configuration.
Credential-pattern masking runs on classifier evidence before excerpting and
again at payload assembly, not on generation messages. Selected text can still
contain private data. See [privacy and limits](classifier-advisor.md#privacy).

A candidate ID represents the tier, canonical representative model, and effort.
An optional activity answer describes the durable goal. An independent phase answer can select ops for bounded verification or execution, or a same-tier debug/code preference for an ops goal that requires reasoning/production. The resulting activity resolves the actual matrix cell;
it cannot extend the matrix or change the cell's generation fallback list.
The adapter rejects unknown IDs, invalid confidence, malformed distributions, and oversized responses.
It accepts only a current candidate. The [classifier guide](classifier-advisor.md) documents configuration and probability selection.

One absolute deadline covers context preparation, HTTP attempts, backoff, and response reading.
Only documented transient statuses qualify for a retry inside that deadline.
Initial and background operations share a bounded [outage circuit](classifier-advisor.md#temporary-classifier-outages)
per provider runtime and approval identity. An open circuit follows the same
baseline/incumbent paths as unavailable advice.

## Route reuse and generation

```mermaid
sequenceDiagram
    participant Pi as Pi caller
    participant R as Router
    participant J as Selected advisor
    participant M as Pi model registry
    Pi->>R: New user turn
    opt Advice eligible
        R->>J: Bounded text and candidate IDs
        J-->>R: Choice, confidence, distribution
    end
    Note over R: Controls<br/>and engine
    R->>M: Revalidate and delegate
    M-->>R: Generation events and usage
    R-->>Pi: Forward stream
    Pi->>R: Tool results for the same turn
    Note over R: Validate tools<br/>Use fresh review<br/>and engine
    opt Periodic review eligible
        R->>J: Current-loop bounded text (background)
    end
    R->>M: Delegate current eligible route without awaiting review
    M-->>R: Continuation events and usage
    R-->>Pi: Forward stream
```

Concurrent callers for one turn share the advisor request and its deadline.
Only the last departing caller can cancel the shared initial transport. Background reviews have their own bounded lifetime linked to the caller and provider registration. Their branch snapshot is checked as ancestry, not exact full-branch equality; normal assistant/tool appends do not invalidate a fresh result.
The bounded cache stores the actual successful route and its immutable selected-cell plan, not only the advisor label. Reuse clears request-local switch/proposal diagnostics. Every terminal background-review observation is allowlisted and recorded separately from generation when history collection is enabled; unique classifier IDs deduplicate a consumed review's repeated metrics.

Reuse requires matching session, user turn, profile, policy, configuration, branch ancestry, model, and tool-result identities.
When the caller omits `sessionId`, the key uses Pi's native session ID.
Changed capabilities or configuration invalidate reuse. New user-role steering messages change turn identity and abort prior background review. A bounded runtime-only goal anchor survives a new user turn only on a valid, confident continuation answer, fenced by native owner, branch ancestry, preceding user-message identity, config and request epoch. Native-provenance notifications preserve the goal and continuation; see [notification recognition](classifier-advisor.md#goals-steering-and-notifications). Valid tool-result continuations can schedule a periodic nonblocking classifier review; only the immediately following request can consume it. Branch/policy/plan/matrix identity changes, changed message prefixes and expiry drop the result. Phase advice additionally requires an exact context snapshot; appended evidence retains only otherwise valid tier/goal advice. The original provider `sessionId` passes through unchanged.

One-shot effort is claimed after cancellable initial advice against a new
matching native user entry. A first-word control supersedes and consumes the
queue. Both adjust the Table result without Auto ranking or goal mutation. A tier control resolves within the eligible matrix with the accepted activity and destination mode; an effort control makes a request-local immutable derivative with the source plan ID and the exact per-attempt supported effort. Valid reuse checks the current source plan and the actual attempted pair. Keyed continuations do not schedule or apply background route reviews; if reuse fails, do not reparse the previous user prompt. Provider hold and generation fallback handling are unchanged.
Context truncation, the last resort after the window check, removes complete old user turns and preserves system instructions and the active tool chain.
Its text estimate does not guarantee a fit for images or oversized active turns.

## Native child integration boundary

Fresh Pi SDK sessions use fresh extension factories, resource loaders and model
runtimes. Router state is owned by the native session, not the transport
`options.sessionId`; explicit transport IDs still pass through unchanged.
Native lifecycle replacement, Pi `/reload` and shutdown abort the old request
lifetime, advance a request epoch and reset provider caches. A failed or
unchanged `/router reload` fences pending advice without replacing the physical
owner; a valid in-flight reply can finish. Stale provider registrations
and delayed advice/generation cannot mutate the replacement owner's controls,
UI, persistence or cost. Foreign lifecycle events cannot take ownership of an
initialized runtime. A new fork ignores foreign-owner (and legacy unowned)
snapshots. Same-owner branch restoration remains supported.

**Native pi-subagents auto-integration is not implemented.** The current public
provider `streamSimple(model, context, options)` API does not identify its native
caller. A child calling an inherited parent provider is indistinguishable from
a legitimate transport session-ID override. The router does not claim to detect
or fail-close such calls. Do not share router extension/provider runtimes across
parent and child sessions.

Safe upstream integration requires a supported public contract providing:

- A fresh session-local extension factory/runtime and provider registration.
- Native caller/session binding available to delegation, independent of transport IDs.
- The child's effective **physical** model allowlist, after inherited restrictions.
- Its inherited maximum thinking level, distinct from the current effort setting.

Pi 1.1.0's `ExtensionContext.scopedModels`/SDK `scopedModels` describe session
model cycling; `thinkingLevel` describes current effort. They do not establish
the effective inherited physical scope or thinking ceiling required here.
The router does not reinterpret them as that security contract, invent a private
environment carrier, add a pi-subagents dependency, or auto-register unrestricted
child routes. In-memory SDK isolation tests establish only fresh-runtime behavior,
not native pi-subagents policy propagation.

## Failure behavior

| Event                                                                     | Router action                                            | Boundary                                                           |
| ------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------ |
| Initial advisor times out, abstains, or returns invalid advice.           | Select the eligible baseline.                            | Do not call a second advisor.                                      |
| Background review fails, is stale or expires.                             | Keep the valid eligible incumbent.                       | Do not delay generation or apply old advice.                       |
| An explicit pin has no eligible route.                                    | Return an error.                                         | Do not substitute another tier.                                    |
| The caller cancels.                                                       | Stop the request.                                        | Do not start baseline generation or retry.                         |
| Generation fails before visible content.                                  | Try an eligible configured fallback, or return an error. | Revalidate the target, skip holds, and account for reported costs. |
| Generation fails after visible content.                                   | End the response with an error.                          | Do not retry on another model.                                     |
| The stream ends without a terminal event.                                 | Return an incomplete-stream error.                       | Apply the same visibility and cancellation limits to retries.      |
| A Google thought-signature continuation loses its compatible prior model. | Fail the continuation.                                   | Do not send it to an incompatible model.                           |

Provider holds filter the matrix before advice **and** the attempts at
delegation. Surviving attempts keep their configured order. A confirmed
account-wide limit can hold a user-defined quota group; a generic 429 cannot.
An attempt can record a hold after output without replaying the response.
Holds belong to the active provider registration and are not persisted in
session snapshots. See [fallback configuration](user-guide.md#configure-fallbacks).

A generation request can also fail for incompatible history. An exact-model
`requiresOwnHistory` declaration prevents switching in **either** direction
across assistant identities, even on a pin or retry. Reported substitutions
can restrict compatibility but never authorize a target. A terminal mismatch
keeps Pi's usage estimate and suppresses effort attribution, cache learning and
the measured-token comparison. A registry-checked reported ID is for transient
display, not model discovery or authentication.

## State and cost

| State                   | Lifetime          | Contents                                                                                                          |
| ----------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| Provider runtime | Current registration | Turn hashes, branch identity, tool IDs, shared advice, goals, plans, circuit, provider holds, cache observations, votes and dwell. |
| Extension runtime | Current owner and branch | Session engine override, one-shot effort, current engine snapshot and opt-in replay buffer. No restore from session records. |
| `router-state` entries  | Pi session branch | Profile, pins, effort, mode override, cost, display controls, latest decision and up to 50 generation/review observations with native owner identity. |
| Profile preference file | Across sessions   | Last explicitly selected profile. Explicit startup selection takes priority.                                      |

Snapshots use deep copies and field-level validation.
They exclude raw advisor responses, prompts, credentials, endpoints, and remote explanations.
Local classifier request IDs support deduplication within retained history. They are not provider authentication or cache-affinity IDs.

Every terminal attempt contributes its reported cost before a fallback decision.
Missing usage remains unknown. Advisor costs are outside the generation budget.
The final UI update cannot prevent persistence.

Pi's `calculateCost()` prices hypothetical workloads, not the accumulated
budget. The common tariff helper applies the prompt-wide tier, including
reads and writes, to a scratch usage object. The measured all-new/all-read
comparison is diagnostic. Table's review check retains its legacy cold-first
path without explicit cache or return policy or disabled retention. Auto
uses horizon estimates, reuse observations and evidence scales. See [cost
assumptions](user-guide.md#read-costs-and-cache-data) and [evidence limits](evaluation.md#cost-method).

The branch ledger stores allowlisted decision summaries, not engine inputs.
Replay captures are separate, bounded, opt-in and invalidated on lifecycle
changes. An explicit [export](user-guide.md#export-a-decision-replay) writes
versioned selector inputs with step-local ordinals. The offline reader calls
the same pure selector; no transcript, registry, inference or policy mutation
is required. A recorder failure cannot trigger a generation retry.

Applied inspector drafts activate at an owned user boundary: `before_agent_start` handles ordinary prompts, and the awaited user `message_end` handles consumed steering/follow-up messages. Input queueing, assistant messages and tool results do not activate them. Both paths share atomic validation, logical-model refresh and persistence.

## Module ownership

| Module                   | Responsibility                                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `index.ts`               | Wire Pi lifecycle hooks, extension state, branch restoration, commands, provider, and UI.                                                                    |
| `config.ts`              | Load, merge and normalize configuration and per-target default-mode metadata, preserving explicit declarations.                                              |
| `model-metadata.ts` | Reconcile exact aliases and preserve model restrictions independently of route-local declarations. |
| `effort-queue.ts` | Bind one pending effort step to native owner, profile, ancestry and the next matching user entry. |
| `activity-presets.ts`    | Exact-ID family recognition, built-in activity declarations and default-owned OpenAI mode preferences. No auth or transport.                                 |
| `domain.ts`              | Parse canonical model references and validate pure tier, effort, and pin values; no config I/O.                                                              |
| `routing.ts`             | Build immutable eligible cell plans and apply baseline, pin, budget, input, context-fit, and effort policy.                                                  |
| `modes.ts`               | Resolve mode and effective switch policy; retain deterministic custom/legacy transforms.                                                                     |
| `escalation.ts`          | Detect repeated tool failures and hold the escalation floor.                                                                                                 |
| `provider.ts`            | Register logical profile models from live capabilities, create the provider-scoped turn cache, and adapt Pi's stream API.                                    |
| `provider-request.ts`    | Build turn identity, validate continuation reuse, resolve a current matrix cell, and coordinate classifier advice.                                           |
| `provider-engine.ts`, `provider-economics.ts` | Bind validated plans, history boundaries, holds, ratings and prices to selection and dispatch. |
| `engine/`, `evidence/` | Pure candidate ranking, movement checks, decision snapshots and exact capability lookup. |
| `provider-learning.ts`, `economics/` | Fence learning updates; track bounded cache estimates and price tariffs, horizons and return risk. |
| `provider-replay.ts`, `observability/` | Fence runtime captures; sanitize records, aggregate retained metrics, encode, export and replay one-step comparisons. |
| `privacy/` | Mask classifier text and track transient failures per runtime and classifier approval. |
| `provider-turns.ts`      | Keep bounded continuation/advice caches and retain selected plans and reference-count shared classifier flights for one session-owned provider registration. |
| `provider-failover.ts`   | Capture allowlisted provider evidence, classify failures and track bounded in-memory model and quota-group holds.                                            |
| `provider-generation.ts` | Revalidate physical targets, run configured generation fallbacks before visible content, account for attempts, and forward events.                           |
| `provider-runtime.ts`    | Wait for the model registry and bridge request preparation/generation to Pi streams, persistence, and status updates.                                        |
| `context.ts`             | Resolve native notification provenance, select bounded classifier text and extract generation input.                                                         |
| `classifier.ts`          | Build typed bounded requests, call Pi's classifier registry, enforce deadlines, and validate advice.                                                         |
| `choice.ts`              | Define the provider-neutral rubric, candidate identity, and strict response validation.                                                                      |
| `economics.ts`           | Produce observed generation metrics and diagnostic hypothetical comparisons.                                                                                 |
| `switch-policy.ts`       | Evaluate catalog switch estimates, exact-model effort/cache metadata, confidence override and cost holds.                                                    |
| `state.ts`               | Validate, copy, and persist allowlisted branch-safe snapshots.                                                                                               |
| `commands.ts`            | Register router commands and completions.                                                                                                                    |
| `ui/preview.ts`          | Project current and queued text-only preferences through the same matrix builder as generation. No auth or request-context attestation.                      |
| `ui.ts`                  | Format and publish the route strip and expose the native inspector entrypoint.                                                                               |
| `ui/runtime.ts`          | Own transient snapshots, queued control transactions, observations, and capability revalidation.                                                             |
| `ui/controls.ts`         | Validate control edits without terminal dependencies.                                                                                                        |
| `ui/presentation.ts`     | Format sanitized snapshots and fixed local reasons without host or terminal dependencies.                                                                    |
| `ui/diagnostics.ts`, `ui/insights.ts` | Present current engine choices, holds, evidence, policy and branch diagnostics. |
| `ui/format.ts`           | Format money, time, percents, model names and tier bars. One source for every surface.                                                                       |
| `ui/notices.ts`          | Build the model-change line, short decision reasons and the shared thinking messages.                                                                        |
| `ui/output.ts`           | Draw multi-line command output as a session entry that stays out of model context.                                                                           |
| `ui/quick.ts`, `ui/dock.ts` | Render Quick and the fullscreen strip. Both use `ui/choices.ts` to queue a single control through the transaction adapter or the one-turn effort queue. |
| `ui/layout.ts` | Resolve panel placement, map pointer events to rendered terminal cells and read the package version. |
| `ui/inspector.ts`        | Render and operate the native Pi terminal inspector.                                                                                                         |
| `types.ts`               | Define shared contracts.                                                                                                                                     |

Request preparation applies routing policy and uses provider-scoped coordination for classifier advice. Generation validates and delegates each physical target through Pi. State and UI do not import provider or classifier transport. `ui/controls.ts` and `ui/presentation.ts` do not import the terminal inspector, TUI, or Pi transport APIs. `domain.ts` has no configuration I/O. Structured classification and generation both use Pi's registry, not a parallel authentication layer.

The Quick panel and detailed inspector read a sanitized presentation snapshot through one `/router`
command family. `ui/presentation.ts` formats fixed local reasons, short glyph reasons and per-tier usage rows. `economics.ts` also reprices measured token counters on another model for the Usage estimate; a model without a positive tariff yields no estimate.
It makes no advisor calls. The editor widget and keyed status are mutually exclusive.
An inline panel temporarily replaces the editor. An overlay covers content without reflowing the transcript.
Layout overrides live in branch state, not the routing draft. Pi owns the footer, editor and input dispatch. Now, Routes, Classifier, Usage and Settings share one inspector interaction. Classifier and Settings share a compare-and-set control draft; Routes keeps a separate sparse-cell draft.
Recorded session cost is projected separately from retained-window history.
Provider observations distinguish
selected advice from attempted/actual generation and cannot affect routing or retries.
A request epoch rejects stale UI observations after a newer request or session reset.
Pending session controls use field-level compare-and-set, activate before the next user run,
and are revalidated against current capabilities. They never enable privacy settings.
The inspector's transient state is cleared on reload, session replacement, and shutdown.
Activated pins and effort retain the existing branch persistence.
Usage separates profile views from overlapping all-profile branch aggregates. Neither creates a new accounting ledger. Model switches require adjacent known generation targets; effort-only changes are separate and review-only records cannot establish a generation transition. Classifier last-operation diagnostics are transient, allowlisted observations independent of history collection, refreshed when the selected advice is available. They never attest backend authentication.

Strict TypeScript, Biome cycle and directional-import rules, a production-only complexity ratchet, and per-module V8 coverage gates protect these boundaries. Behavior tests use Pi 1.5.2 SDK types, real host startup, and in-memory providers; the extension supports Pi 1.1.0 and newer. Classifier transport tests use synthetic fixtures. They do not use live credentials.
