# Classifier advisor

The router uses one text-capable classifier from Pi's public registry. Pi owns
provider APIs and authentication. The classifier advises a route; a separate
generation model answers the user.

**Setup order:** register the classifier → authenticate in Pi → select and approve
its exact reference in user configuration → reload → inspect the decision.
A model appearing in the catalog does not prove that its credentials or server work.

## Supported models

| Classifier                  | Canonical reference                               | Setup                                                            |
| --------------------------- | ------------------------------------------------- | ---------------------------------------------------------------- |
| Joey | `openrouter/baseten/joey-1` | OpenRouter via Pi |
| Elephant | `openrouter/baseten/elephant-1` | OpenRouter via Pi |
| Clef 2 | `openrouter/cloudflare/clef-2` | OpenRouter, not the direct Workers AI provider |
| Jev via OpenRouter | `openrouter/typesafe/jev-1.14` | OpenRouter, not the direct TypeSafe provider |
| Microsoft Decision | `github-copilot/microsoft-decision-1` | GitHub Copilot via Pi |
| Jev 1.16, pinned version    | `typesafe/jev-1.16.0`                             | Register if absent; TypeSafe API key                             |
| Jev, provider-managed alias | `typesafe/jev-latest`                             | Pi's built-in TypeSafe classifier; alias can change              |
| Clef                        | `cloudflare-workers-ai/@cf/cloudflare/clef`       | Cloudflare API key and account ID                                |
| Clef Flash                  | `cloudflare-workers-ai/@cf/cloudflare/clef-flash` | Same Cloudflare credentials                                      |
| Clef Omni                   | `cloudflare-workers-ai/@cf/cloudflare/clef-omni`  | Register if absent; same Cloudflare credentials                  |
| OpenAI Decisions            | `openai/gpt-6-luna`                               | OpenAI API key, not ChatGPT/Codex subscription credentials       |
| Local Ollama / Nimble       | `ollama/nimble`                                   | Register classifier; Ollama 0.35+ running with Nimble downloaded |
| Local llama.cpp             | `llama.cpp/<registered-model-id>`                 | Connect and load a compatible model through Pi                   |

Other Pi-registered text classifiers work through the same path. The router
does not limit selection to this table. It does not combine classifier answers
or fail over to a second classifier.

The [disabled classifier example](examples/router-026/classifiers.json) lists
seven exact approval examples. Pi 1.10.0's public catalog listed all seven;
the locked Pi 1.5.2 catalog listed six, including Joey and Elephant but **not**
OpenRouter Clef 2. These are [registration checks](examples/router-026/README.md#catalog-checks),
not provider tests. Keep only the approval you intend to grant. A generation
registration does not establish a text classifier with the same name.

### Pinning Jev 1.16

Use `typesafe/jev-1.16.0` to request that exact version.
Do not assume `jev-latest` or `jev-preview` stays on a particular version.
Check [TypeSafe's model documentation](https://docs.typesafe.ai/models).

The reference configuration selects Jev 1.16 as an example but leaves the advisor
disabled. The router itself has no default classifier. A configured reference
does not register a missing model or enable external requests.

## Configure a model

### 1. Register missing classifier entries

First inspect **`/router classifier` → Classifier model**.
The list comes from Pi's registered text-classifier catalog.

Install the optional catalog extension only if a classifier you want is missing.
Pi and the router work without it: use an existing registered classifier, or
leave advice disabled to use the configured eligible baseline.

The router package does not install extra provider catalogs. For Pi **1.3+**,
the optional [classifier catalog example](examples/classifier-catalog.ts)
adds Jev 1.16, Clef Omni and local Ollama/Nimble. It reuses Pi's native API
implementations and preserves their built-in catalogs. Pi's `models.json`
overrides still apply.

From a checkout of this repository:

```sh
mkdir -p ~/.pi/agent/extensions/classifier-catalog
cp docs/examples/classifier-catalog.ts ~/.pi/agent/extensions/classifier-catalog/index.ts
```

Copying the example into this directory makes it a globally discovered Pi
extension. Pi loads it at startup even when router advice is disabled; an import
failure can prevent startup. Registration alone does not enable advice or send
classification requests.

The example imports `builtinProviders` through
`@earendil-works/pi-ai/providers/all`, which Pi's bundled extension loader exposes.
It preserves the TypeSafe and Cloudflare catalogs and reuses the TypeSafe
classifier implementation for local Ollama. Direct imports of individual
provider or API modules can fail in the bundled loader even when their files
exist in the installed package.

Do not load it alongside another extension that owns the `typesafe`,
`cloudflare-workers-ai` or `ollama` provider ID.

Updating the router npm package does not replace a separately installed catalog
extension. After updating this checkout, copy the example again and restart Pi.
If chezmoi manages the target, update its source instead:

```sh
chezmoi source-path ~/.pi/agent/extensions/classifier-catalog/index.ts
```

Copy the repository example to the source path printed above, then apply only
that target and restart Pi:

```sh
chezmoi apply --include files ~/.pi/agent/extensions/classifier-catalog/index.ts
```

To check the example against an installed Pi 1.3+ without inference, run this
from the checkout:

```sh
PI_TEST_BINARY="$(command -v pi)" npm run test:classifier-catalog
```

The explicit executable tests the installed Pi version rather than the checkout's
development dependency. The check starts an isolated Pi RPC session with only
this extension and checks that startup succeeds.

Pi 1.3's `models.json` adds chat models, not classifier entries. Register missing
classifier metadata through a Pi provider extension.
The example uses `typesafe-system-one` for Jev and Ollama, and
`cloudflare-workers-ai-system-one` for Clef Omni.
See [Pi's custom-provider guide](https://github.com/earendil-works/pi/blob/v1.3.0/packages/coding-agent/docs/custom-provider.md).

### 2. Authenticate or start the local service

Keep credentials in Pi, never in `model-router.json`.
Run `/login` and choose the provider's API-key method, or use the environment
variables below. Local Ollama does not require a real API key.

- **OpenRouter or GitHub Copilot:** authenticate the corresponding provider in Pi. Approval is specific to that provider.
- **TypeSafe:** configure the provider through Pi, or set `TYPESAFE_API_KEY`.
- **Cloudflare:** configure the key and account ID through Pi, or set
  `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID`.
  [Clef Omni](https://developers.cloudflare.com/workers-ai/models/clef-omni/)
  uses the same account and API as Clef.
- **OpenAI:** use API-key authentication for the `openai` provider.
  [Decisions](https://developers.openai.com/api/docs/guides/decisions) does not
  accept ChatGPT/Codex subscription tokens. Stored OAuth credentials can take
  precedence over `OPENAI_API_KEY`; setting that variable alone does not change
  an existing login method.
- **Ollama:** start the Ollama app, or run `ollama serve` in another terminal.
  Then download the decision model:

  ```sh
  ollama pull nimble
  ```

  [Ollama's native decision API](https://docs.ollama.com/capabilities/decision)
  uses `/v1/systemone`. The example defaults to local port 11434 and respects
  existing `ollama` provider settings in Pi's `models.json`.
  A remote endpoint override sends text to that server, not necessarily your machine.
  A regular Ollama chat model does not become a classifier because it can
  generate JSON. Catalog registration does not start the server or download weights.

- **llama.cpp:** use Pi's `/login llama.cpp` and `/llama` controls.
  Select the exact classifier ID Pi registers for the connected model.

All routing advice is **text-only**, including when the selected classifier can
process images, audio or video.

### 3. Select and approve the classifier

Put advisor settings in **user** `~/.pi/agent/model-router.json`.
A custom Pi agent directory changes this path.
Merge these settings with your existing profiles, or adapt this complete example:

```json
{
  "debug": true,
  "advisor": {
    "enabled": true,
    "model": "typesafe/jev-1.16.0",
    "timeoutMs": 10000,
    "reviewEveryRequests": 4,
    "confidenceThreshold": 0.65,
    "probabilityThreshold": 0.6,
    "maxStateTokens": 3000,
    "maxRetries": 1
  },
  "profiles": {
    "personal": {
      "advisor": {
        "models": ["typesafe/jev-1.16.0"]
      },
      "high": {
        "model": "openai-codex/gpt-6.2-sol",
        "thinking": "high"
      },
      "medium": {
        "model": "openai-codex/gpt-6.1-terra",
        "thinking": "medium"
      },
      "low": {
        "model": "openai-codex/gpt-6-luna",
        "thinking": "high"
      }
    },
    "work": {
      "advisor": { "models": [] },
      "medium": {
        "model": "openai-codex/gpt-6.2-sol",
        "thinking": "medium"
      }
    }
  }
}
```

Replace the **generation** references with models available in your Pi setup.
They are not the classifier model.

`profiles.<name>.advisor.models` is an approval list, not a fallback chain.
Only the current selection (user setting or session override) receives text. An empty list disables
advice for that profile. Approval for one profile does not approve another.

References must be exact `provider/model-id` values. Router aliases such as
`fast` are not accepted. A qualified Pi catalog ID such as
`typesafe/jev-latest` is accepted, but can resolve to a different upstream version.
Project `.pi/model-router.json` cannot select, tune, enable or approve classifiers.

### 4. Reload and check the result

After adding or changing a provider extension, run **`/reload`** in Pi.
After changing only router configuration, run **`/router reload`**.

Then run:

```text
/router profile personal
/router log on
```

Send a new user request, then inspect `/router` or `/router log`.
The **Now** section distinguishes the selected route from the delegated model.
Pi's normal model label can remain `router/personal` while the physical route changes.

`/router log on` starts collecting new decisions immediately. Use
`/router log off` to stop collection. Neither command reconstructs older history.
`/router reload` preserves the current logging toggle, even after changing
`debug` in the file. Resumed sessions also restore their saved toggle.
Use the log commands to change collection in an existing session.
The Usage screen's zero retained decisions does not mean no generation occurred.

## Change classifier

Change **both** the selected model and the active profile's approval list.
For example, merge these fields into the existing user configuration:

```json
{
  "advisor": {
    "enabled": true,
    "model": "cloudflare-workers-ai/@cf/cloudflare/clef-omni"
  },
  "profiles": {
    "personal": {
      "advisor": {
        "models": [
          "typesafe/jev-1.16.0",
          "cloudflare-workers-ai/@cf/cloudflare/clef-omni"
        ]
      }
    }
  }
}
```

This fragment does not replace your profile's generation tiers.
Use another exact reference from the table for OpenAI, Ollama or llama.cpp.

The **Classifier** tab selects a registered text classifier as a **session override**.
Left/Right visits every catalog entry without reordering it. Apply queues the
selection for the next user turn. Selecting **None (session)** stops advice at
that boundary. `/router reload` restores file-backed settings.
The inspector cannot enable advice or grant profile approval. Credentials and
profile approval stay read-only. Session selections reset on reload or replacement.

The tab distinguishes disabled, missing registration, unsupported text input and
missing profile approval. It labels the active selection separately from the
last observed operation's model, source and profile. Diagnostics remain available
with logging off. **Eligible to ask** is not an authentication attestation.

See [inspector controls](user-guide.md#native-inspector).

## Advisor configuration reference

These are router defaults, not guaranteed model-specific optima.

| User configuration field                       | Default      | Meaning                                                                                                    |
| ---------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------- |
| `advisor.enabled`                              | `false`      | Enable only with explicit `true`; omitted advisor means no classifier calls                                |
| `advisor.model`                                | None         | Required exact Pi classifier reference when configuring an advisor                                         |
| `profiles.<name>.advisor.models`               | None         | Exact references approved for this profile; does not register or select models                             |
| `profiles.<name>.advisor.confidenceThreshold`  | Inherit      | Profile-only top-choice, goal, phase and continuity threshold, 0–1; does not select or enable a classifier |
| `profiles.<name>.advisor.probabilityThreshold` | Inherit      | Profile-only cumulative tier threshold, greater than 0 and at most 1                                       |
| `advisor.timeoutMs`                            | `10000`      | Total deadline, including retries; positive and at most 2147483647 ms                                      |
| `advisor.reviewEveryRequests`                  | `4`          | Background review interval, 0–1000 requests; 0 disables reviews, not initial advice                        |
| `advisor.confidenceThreshold`                  | `0.65`       | Top-choice, goal, phase and continuity confidence threshold, 0–1                                           |
| `advisor.probabilityThreshold`                 | `0.6`        | Cumulative tier-probability threshold, greater than 0 and at most 1                                        |
| `advisor.maxStateTokens`                       | `3000`       | Selected text budget, 1–24000 estimated tokens; typed request metadata adds overhead                       |
| `advisor.maxRetries`                           | `1`          | Pi retries, 0–4, inside the same deadline                                                                  |
| `advisor.temperature`                          | Unset        | Optional positive finite value forwarded to Pi's classifier API                                            |
| `advisor.context.currentLoopMessages`          | `8`          | Current-loop message window, 0–40 messages                                                                 |
| `advisor.context.previousTurns`                | `2`          | Earlier dialogue turns, 0–20                                                                               |
| `advisor.context.maxHistoryTokens`             | `500`        | History text sub-budget, 0–24000 tokens, within the total                                                  |
| `advisor.context.toolResults`                  | `last-error` | `none`, `last`, `last-error` or opt-in `recent`                                                            |
| `advisor.context.maxToolTokens`                | `250`        | Tool-result text sub-budget, 0–24000 tokens, within the total                                              |

`debug` controls retained local history, not whether classification runs.
The [complete reference configuration](../model-router.example.json) leaves
both classification and debug collection off until you enable them.
Credentials, endpoints and API keys are not valid advisor fields.

Profile thresholds inherit the global values when omitted. Add overrides beside
the existing `profiles.<name>.advisor.models` approval list, without replacing it.
Lowering confidence accepts more top-tier, goal, phase and continuity answers directly. Lowering
the cumulative threshold can select a lower tier when confidence is insufficient.
These are risk-policy choices, not measured model-quality guarantees. Other
profiles retain their own thresholds. Project files cannot override them.

## Bounds and selection

The default deadline is 10 seconds and covers local context preparation plus classification. Caller cancellation aborts the operation and does not start generation. Pi retries according to `advisor.maxRetries` (default 1 retry), within the same total router deadline.

An eligible initial user request makes one approved `modelRegistry.classify()` operation and awaits it. On valid tool continuations, the router can make a separate background review every `advisor.reviewEveryRequests` requests (default 4; 0 disables). It never waits for that review before generation. A completed review is eligible only on the immediately following request; otherwise it expires. Session/branch/turn/config/policy/matrix changes or a changed message prefix invalidate it. Appended evidence expires phase advice even when tier/goal advice remains valid; stale verify/execute cannot switch newer work to ops. Failed, uncertain or stale reviews keep the eligible incumbent instead of resetting a running task to the baseline. The [switch policy](routing-modes.md#tune-switching-policy) distinguishes new tasks from confirmed continuations. Every completed review's allowlisted diagnostics can enter retained history, including reviews that never apply; unknown or late/unreported costs remain unknown, not free.

These rules describe **advice**, not the final model. [Auto](user-guide.md#how-auto-ranks-routes)
uses the validated tier as demand and can select a different cell. Shadow
compares that policy locally with Table; it never sends a second request.
A one-turn effort queue or prompt keyword can still allow initial advice but
suppresses route reviews for the controlled turn.

Both initial choices and reviews use one approved `modelRegistry.classify()` operation. Normally it
asks the existing typed `route` choice among eligible tier representatives and
`uncertain`. Candidates show the prevalidated default-owned preferences or custom transforms after the [routing mode](user-guide.md#choose-a-routing-mode) is applied. [Built-in presets](activity-routing.md) supply specialization cells for recognized profiles without enabling or approving advice. With activity routing on and meaningful eligible specialization
plans, it also asks independent typed `activity` and `phase` choices. The existing
`activity` wire field now describes the durable task goal, not the immediate
phase. When there is no confirmed current-turn anchor, the same operation also
asks whether the request independently establishes a new task or continues prior
work. Only positive new-task evidence can seed an anchor; no anchor is not evidence
of a new task.
These answers are not multiplied into a joint distribution. Pi can implement the
operation using several bounded HTTP requests.

The goal is the requested final deliverable: an implementation, required fix,
configuration or test artifact is code, including when diagnosis is needed first.
Debug means a cause/diagnosis report without a required implemented fix. Ops means
specified operations as the final deliverable, not CLI use or authoring config.

Tier advice accepts the top candidate at or above `confidenceThreshold`.
Below it, the classifier proposes the lowest tier whose cumulative probability
reaches `probabilityThreshold`. Abstention counts toward the eligible baseline
on an initial request and toward the running tier during a tool-loop review;
it does not help a review justify a downshift.

The router keeps the reference tier if a cumulative proposal moves above
both that tier and the classifier's top choice. For example, with a medium
baseline, a low-confidence medium choice cannot jump to high to reach the
cumulative threshold. The reference is the baseline on an initial request and
the incumbent on a review. An independently accepted activity can still choose
a cell at the retained tier. The inspector's `choice` and `selectedTier` describe
the classifier; compare them with the tier actually run. Table applies the switch-cost check to fresh in-loop proposals.

Goal, phase and continuity require their own valid choice/distribution and
confidence at or above `confidenceThreshold`; they never use the cumulative
tier rule.

An accepted goal resolves the chosen tier's current prevalidated cell, or its
generic plan if there is no eligible specialization. A valid, confident `verify`
or `execute` phase can instead select the `ops` cell: verify is only specified
checks and status reporting, and execute is only specified operations such as a
commit or deploy. Work still requiring edits or diagnosis is not execution-only.
For non-ops goals, other phases retain the goal activity. A durable ops goal
instead uses the same-tier debug preference for accepted `reason` and the
same-tier code preference for accepted `produce`, without changing the goal.
Explicit cells and null/use-tier resets remain authoritative. With no declared
floor and unknown model suitability, keep an eligible same-tier ops specialization
rather than blindly replacing it with inherited generic; price is not capability evidence.
The accepted engineering preference remains runtime-only and separate from the
physical plan. Valid continuations reuse it when repeated failures raise the
tier, resolving the new tier's floor and reset ownership again. Refused advice
can update diagnostics but cannot replace this accepted preference.
Ops with `report`, uncertain, missing, malformed or low-confidence phase retains
an eligible incumbent on continuations; fresh uncertainty uses the conservative
baseline. It cannot introduce a new ops discount or cold hop.
Any native notification after the current request suppresses phase-derived
changes because its association cannot be established. These are classifier
judgments, not guarantees of savings or semantic accuracy. Diagnostics show the
goal and phase separately from the effective route activity. Historical
activity-only records keep their original label; Usage does not pool those
labels with goal/phase effective-activity counts.

Missing, malformed, low-confidence or `uncertain` goal activity keeps valid tier advice but uses that tier's
generic plan; if it is unavailable, use the deterministic eligible baseline.
Invalid tier advice or a classifier error uses the initial baseline or retains
the eligible review incumbent, never another advisor. Representative IDs cannot themselves authorize a physical
target. Generation revalidates each attempt in the selected cell's immutable plan.

One tier with distinct activity plans asks `activity` and `phase`, without `route`. One effective plan
bypasses advice. Off/no meaningful overrides preserve the old route-only request
and selection behavior. An effort override that erases activity differences also
removes the activity question.

A profile pin and soft-budget policy bypass advice. One effective plan bypasses advice. Tool continuations reuse a valid route unless an eligible background review is ready at the next request. The advisor cannot introduce a route or change generation permissions.

### Temporary classifier outages

Initial calls and reviews share a runtime circuit for the same profile,
classifier settings and approval. Three consecutive transient outcomes
(network errors, deadlines, HTTP 408, 429 or 5xx) pause calls for 30 seconds.
Retries within an operation are not separate votes or outages. During the pause
advice is unavailable: initial selection uses the baseline and a valid review
keeps the incumbent. No backup classifier runs.

After cooldown the next eligible call tests recovery; concurrent calls cannot
start another probe. Another transient failure restarts the pause. A completed
non-transient outcome clears the streak. Caller cancellation, missing approval
and stale completions do not count as outages. The circuit holds at most 64
identities and resets on configuration replacement or provider disposal. This
is separate from [generation holds](user-guide.md#share-a-quota-hold-across-models).
Readiness alone does not mean Pi made a network request. Retained latency and
outcome counts on **Classifier** span profiles and classifiers, not accuracy.

## Goals, steering and notifications

A human request or steering message starts a new routing turn. Pi also converts
extension messages to user-role messages, but a progress notification must not
replace the task goal or break a valid tool continuation.

After accepted goal advice and positive semantic new-task evidence, the router
keeps a bounded, runtime-only goal anchor. A short approval is never its own anchor.
On the next user turn it uses that anchor only when the classifier positively
identifies a continuation. A new-task answer replaces it with the current request;
a missing, invalid or uncertain relation discards it and uses the local baseline.
Missing native session identity or branch ancestry disables anchor reuse. Session,
branch, preceding user-message identity, configuration and request epoch fence the
anchor; reviews and notifications cannot update it. Reload, native tree navigation or provider disposal
clears it. Text is not persisted in router state.

A classifier that does not return a valid phase keeps a non-ops goal route; ops follows the conservative rule above. Missing or
uncertain continuity without a prior anchor keeps otherwise valid advice but does
not seed an anchor. With a prior anchor, ambiguous continuity uses the baseline
rather than guessing whether the old goal applies. The current request is never
sent as its own activeGoal candidate.

The router uses native branch metadata, never message wording:

- An extension can mark a custom message with
  `details: { router: { intent: "notification" } }`.
- The exact `subagent-notify` and `subagent-incremental-child-notify` completion
  types are notifications by default, including when they wake an idle parent.
  They retain the accepted task route rather than starting a new initial
  classification. Valid tool continuations still use the configured review
  cadence unless a [prompt keyword](user-guide.md#adjust-one-turn-with-a-prompt-keyword)
  controls the turn. This recognizes result notices only; it does not enable
  inherited/shared subagent provider runtimes.
- `details: { router: { intent: "steering" } }` starts a new routing task,
  including on a completion-type message.
- User-level `profiles.<name>.notificationTypes` adds exact native custom types.
  For example, `["intercom_message"]` keeps intercom text as progress without
  replacing that profile's routing goal. It does not remove the message from
  generation or hide it from the assistant. Other profiles are unaffected.
- Explicit steering intent still wins over a configured notification type.
  Unknown types and invalid intent values retain steering behavior.

Type names match literally: `intercom_message` is not a regex or a prompt-text
pattern. Text such as `**From a peer**` alone never suppresses a new user goal.
Unmarked intercom messages still get initial advice as potential new tasks.
If the prior physical route is still eligible and has evidence of reusable cache,
Table and Auto can keep it when the proposed first input would cost more than
the switch policy allows. Strong advice can move it. This price comparison
does not keep the old task or its votes, hide the new message, or override a
pin, explicit control, or safeguard. To bypass it for an assignment, send
explicit `steering` intent. Project files cannot set notification types.

Recognition requires matching content and timestamp on the current native
branch. Missing or ambiguous provenance retains steering behavior. Notification
text remains eligible as bounded recent dialogue; it shares the current-loop
message window and history token budget. Notification metadata is not sent to
the classifier or persisted by the router.

Generation still receives the notification and the original goal/tool chain.
Context eligibility counts the full request, and truncation does not treat an
identified notification as a new removable-turn boundary. Pins, budgets,
cancellation and advice freshness checks keep their existing precedence.

## Privacy

The classifier gets bounded text, not the whole Pi transcript:

- The current request and any runtime goal anchor. The anchor is limited to
  256 estimated tokens and one quarter of `maxStateTokens`. With current-loop
  messages, the request excerpt uses at most half the remaining text budget.
- Recent user and assistant dialogue, including notifications. The current
  loop window defaults to eight messages. Previous dialogue, current progress,
  the anchor and tool evidence share the total text budget.
- `toolResults: "last-error"` (default) includes the latest tool result only if
  it failed. `last` allows the latest result regardless of success. `recent`
  allows multiple results in the current loop window. With no current-loop
  tool result, the previous turn's last result can qualify **even with
  `previousTurns: 0`**. Use `toolResults: "none"` to exclude tool evidence.
  A successful current-loop result does not revive a previous error.

The router excludes system prompts, tool definitions, thinking blocks, tool
arguments, image/binary blocks and raw router configuration. Native local shell
(`!`) commands and their results, and Router command readouts, are also omitted
when Pi identifies them in the active branch. This does not change what Pi sends
to the generation model.

Before clipping classifier excerpts, the router masks common credential
patterns, including authorization headers, key/value assignments, recognizable
tokens, URL credentials, common curl user/password arguments, kubeconfig client
credentials and private-key blocks (including split blocks).
It filters current text, dialogue, goal anchors and permitted success or error
tool text. It checks the final request against the 28,000 estimated token limit
and any smaller known classifier window, including typed metadata. The request
also contains the choice rubric, candidate identifiers, model references and
efforts.

**Masking can miss secrets and personal data.** It is not a confidentiality
boundary. It does not sanitize the original Pi transcript or generation input.
User or assistant text can still contain copied output. Leave advice disabled if the
selected provider must not see this material. Neither Auto nor logging grants
consent.

The router retains allowlisted local model identity, numeric usage/cost diagnostics, and route-selection results. It discards provider error text and classifier explanations. Pi remains responsible for authentication and model execution.

## Troubleshooting

| Symptom                                                  | Check                                                                                                                                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Classifier unavailable → baseline`                      | Check registration, Pi credentials, `advisor.enabled` and the active profile's exact approval. Initial advice failure uses the baseline; a failed background review keeps the eligible incumbent. |
| Authentication or API error                              | Configure credentials in Pi, not router configuration. For OpenAI, use API-key authentication rather than ChatGPT/Codex subscription tokens.                                                      |
| Timeout                                                  | Raise `advisor.timeoutMs` within its documented range, or choose a faster configured classifier. Local model loading also consumes the deadline.                                                  |
| Model does not appear in Classifier                        | Register it in Pi first, then `/reload` after adding a provider extension. The router cannot create a classifier from a name alone.                                                               |
| Selecting a model still does not run it                  | The inspector cannot enable the advisor or grant approval. Update user configuration, then `/router reload`.                                                                                      |
| Enabled and approved, but no classifier call             | Check pins, budget, eligible plan count and the [outage cooldown](#temporary-classifier-outages).                                                                                     |
| The model name does not change                           | Tiers can use one physical model with different effort. Inspect actual tier/effort in Now, not only Pi's logical `router/<profile>` label.                                                        |
| Jev still uses 1.13                                      | Use the pinned `typesafe/jev-1.16.0` reference instead of assuming `jev-latest` resolves to 1.16.                                                                                                 |
| Ollama is listed but requests fail                       | Confirm the server is running, Nimble is downloaded, and the configured endpoint supports `/v1/systemone`. A catalog entry is not a server health check.                                          |
| Usage has zero retained decisions                        | Run `/router log on` and send a new request. Old history is not reconstructed.                                                                                                                    |
| Legacy `jev` settings load but routing stays at baseline | Follow the [migration steps](user-guide.md#from-011x-to-012x). Retired provider settings do not enable the current advisor.                                                                       |
| Image classification was expected                        | The router intentionally sends text only.                                                                                                                                                         |

Pi model reference: [Use classifier models](https://github.com/earendil-works/pi/blob/v1.3.0/packages/coding-agent/docs/models.md#use-classifier-models).
