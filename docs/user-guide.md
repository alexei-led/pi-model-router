# User guide

A profile maps up to four tiers to models and reasoning effort.
The tiers are `micro`, `low`, `medium`, and `high`. They do not control tool permissions.
Pi supplies the providers, credentials, and tool permissions.

[First profile](#first-profile) · [Try Auto](#try-shadow-then-auto) · [Inspector](#native-inspector) · [Commands](#command-reference) · [Configuration](#configuration-reference) · [Costs](#read-costs-and-cache-data) · [Replay](#export-a-decision-replay) · [Migration](#migration)

## First profile

1. Open Pi's `/model` selector to find available models.
2. Authenticate the chosen providers through Pi.
3. Create `~/.pi/agent/model-router.json`.
4. Add a profile to that file.

This example uses illustrative model references. Replace them with models and effort levels that your Pi registry supports.

```json
{
  "profiles": {
    "auto": {
      "baselineTier": "medium",
      "medium": { "model": "openai-codex/gpt-6.1-terra", "thinking": "medium" },
      "low": { "model": "openai-codex/gpt-6-luna", "thinking": "high" }
    }
  }
}
```

5. Run `/router reload`.
6. Run `/router profile auto`.
7. Send a short request, such as `Reply with ready.`
8. Run `/router` to inspect the result.

With this profile and no active advisor or pin, the completed route has this
illustrative one-line strip:

```text
▂▄▆ GPT 6.1 Terra · medium  balanced  /router
```

The baseline is the configured default, not a tier inferred from prompt words.
For semantic task-based selection, [configure and approve a classifier](classifier-advisor.md#configure-a-model).
The first profile above does not enable one. Its name is `auto`, but its
**engine is Table**. `/router engine` shows the engine and its source.

## Try Shadow, then Auto

A profile names routes. Its [mode](routing-modes.md) sets model and effort
preferences. Its **engine** chooses among the resulting eligible routes:

| Engine | Selection |
| --- | --- |
| `table` (default) | Use the chosen tier and activity cell, subject to the baseline, controls and switch policy. |
| `shadow` | Run Table. Also show what Auto would select **after** movement checks, or why no choice was possible. No second classifier or generation call. |
| `auto` | With fresh accepted advice, treat the advised tier as demand and compare rated cells. It can select another tier. |

Neither `activityPreset: "auto"` nor `effortPolicy: "table"` sets the engine.
Use a new conversation for this example, and review which providers can see
[history](#mixed-providers-and-history) before enabling advice or generation.

1. Review [auto-balanced.json](examples/router-026/auto-balanced.json) in a checkout.
   Merge its `models`, `profiles.balanced` and advisor settings into your **user**
   file, preserving unrelated entries. Check availability in Pi and replace the
   illustrative `capability` ratings with your own. The file sets `engine: "auto"`
   but disables advice and approves nobody. With that file alone and no overrides,
   `/router reload` then `/router profile balanced` uses the eligible baseline
   (normally Terra/medium), **not** a scored selection.
2. If you want semantic selection, [register and authenticate a text classifier](classifier-advisor.md#configure-a-model).
   Only if you consent to sending [selected text](classifier-advisor.md#privacy),
   merge this fragment into that example, keeping its tiers and ratings. Use the
   same exact registered ID in both places. Enabling advice affects **all**
   profiles that approve that ID. This example starts in Shadow:

```json
{
  "advisor": { "enabled": true, "model": "openrouter/baseten/joey-1" },
  "profiles": {
    "balanced": {
      "engine": "shadow",
      "mode": "balanced",
      "advisor": { "models": ["openrouter/baseten/joey-1"] }
    }
  }
}
```

3. Run `/router reload`, `/router profile balanced`, `/router engine default`
   and `/router mode balanced`. Clear any pin or effort override. Check
   `/router classifier` and `/router status`. Send a new user task, then compare
   `/router candidates` with `/router evidence` and **Now**. The offline fixture
   with **scripted** medium demand and a docs goal selects Terra/medium on Table.
   The example rates Luna/medium for docs at 2, also meeting that demand. Auto
   selects that low-tier cell at the fixture prices. A real classifier need not
   give those answers.
4. To use the comparison for generation, run `/router engine auto` and send a
   new task without a prompt control. Look for `ranked` on a fresh decision, not only the engine name.
   For a durable choice, set `profiles.balanced.engine` to `auto` in the user
   file, reload, then clear the session choice with `/router engine default`.
   `/router engine table` forces Table; it does **not** turn off advice.

### How Auto ranks routes

- Demand is `micro` = 0, `low` = 1, `medium` = 2, `high` = 3. Auto compares
  the accepted activity at each tier, or the generic cell there if missing.
  It cannot substitute an unrelated specialization. Only the first eligible
  attempt of a cell competes; retries do not get extra votes.
- Among rated cells, minimize unmet demand. For medium/high demand, `quality`
  next prefers headroom up to 0.5 above demand. Then prefer declared `plan`
  billing if the price is known (in `cost`, even if unknown), lower estimated
  horizon cost, the eligible incumbent, then matrix order. Unknown price ranks
  behind known prices within the same preference group.
- In `balanced` and `cost`, Auto can fit a lower effort on the same physical
  model when it meets demand without increasing the known estimate or changing
  billing preference. When the incumbent is insufficient, an ordinary upgrade
  can prefer a sufficient higher effort on that model. Strong advice can skip
  the intermediate step; `quality` retains its headroom preference. Auto never
  invents a model or effort outside the eligible cells.
- Unrated is **not** zero. Even one rated candidate can win over an unrated
  Table choice. If none are rated, use the permitted Table choice, otherwise a
  permitted continuing incumbent. No permitted selection means an error.
- A pin, reached soft budget, one-turn control, mandatory native continuation, invalid
  continuation, recovery, reuse or no accepted advice bypasses ranking. Initial
  advice failure uses the eligible baseline; failed reviews keep the eligible
  current route. [Stability checks](routing-modes.md#when-a-proposed-move-waits)
  can hold a fresh proposal. No engine grants model access or tool permission.

Shadow uses Table's actual matrix, advice and history, **not** an independent
Auto session. Auto-only restrictions affect the comparison, not Table execution.
Live Auto also filters individual attempts before advice. Its candidate set,
fallbacks, advice and later cache state can therefore differ from Shadow.

### Rate and restrict exact models

These are **user-only** fields. For example, this is a `models` entry plus a
profile patch for the example above. The values illustrate syntax, not facts
about Terra's billing, cache or performance. Merge only verified assumptions.

```json
{
  "models": {
    "operatorTerra": {
      "model": "openai-codex/gpt-6.1-terra",
      "billing": "credits",
      "autoUse": { "cost": "recovery-only", "balanced": "normal", "quality": "excluded" },
      "capability": { "medium": { "default": 2, "review": 2.5 } },
      "cache": { "mode": "automatic", "lifetimeMs": 300000, "lookbackRequests": 4 },
      "effortCacheSharing": "unknown"
    }
  },
  "profiles": { "balanced": { "coldCreditCapUsd": 0.10 } }
}
```

| Field | Meaning |
| --- | --- |
| `models.<alias>.capability` | Key by **effective effort**. Each value is a score from 0 to 3 or an object of activity scores with optional `default`. No inheritance from another effort. |
| `models.<alias>.evidence` | Same effort keys, with dated observations: `score`, `source`, `confidence`, `date` and optional `outputScale`. Matching declarations win, then private evidence. Future observations do not count. No built-in ratings are supplied to live routing. [Convert and check coverage offline](testing/evaluation-026/README.md#bring-your-own-evidence). |
| `models.<alias>.billing` | `plan`, `credits` or `unknown` (default). A declaration, not detected subscription status, balance or free use. |
| `models.<alias>.autoUse` | Per mode: `normal` (default), `recovery-only` (failure recovery, not ordinary fallback), or `excluded`. Applies to Auto attempts, even on the baseline, a pin or a retry. |
| `profiles.<name>.coldCreditCapUsd` | Optional 0–1,000,000 USD. Auto excludes cold `credits` attempts when their first-request estimate is unknown or exceeds this amount. Positive estimated reuse counts as warm. This is **not** a spending cap: it does not cover warm requests, undeclared billing, advice or Table execution. |
| `models.<alias>.cache`, `effortCacheSharing` | [Cache assumptions](#read-costs-and-cache-data), not commands to the provider. |

Metadata applies by exact `provider/model`, even for routes using the full ID.
If aliases disagree, restrictions win (`excluded` over `recovery-only`,
`credits` over `unknown` over `plan`, isolation over sharing); disputed ratings
or cache facts can be dropped with a warning. Every declared quota group can
hold the model. Review warnings in `/router status`.

### Mixed providers and history

The [example profiles and catalog checks](examples/router-026/README.md#catalog-checks)
cover Codex, Anthropic, mixed, DeepSeek, GLM, MiniMax and Kimi. For example,
Pi 1.10.0 listed `openai-codex/gpt-6.2-sol`, `openai-codex/gpt-6.3-astra`,
`zai/glm-5.4` and `minimax/MiniMax-M4`; the locked 1.5.2 catalog did not.
Use the exact provider and case. Registration does not establish access.

A switch or fallback can send conversation history to another generation
provider. With `models.<alias>.requiresOwnHistory: true`, the router will not
enter that exact model from foreign assistant history or leave its assistant
history for another model. The check covers all assistant messages in the
request, including differing reported model IDs, across engines, pins and
fallbacks. An empty router error or cancellation before any model output
does not create a new model identity. Start a fresh session to cross this boundary. It is not a Pi-wide
restriction or a substitute for classifier consent. Google thought-signature
continuations still require a compatible model.

### Nested virtual models

Pi resolves a `pi-virtual` target after the router hands off the request.
The router cannot check that physical destination in advance. Use direct model
references when enforcing restrictions:

- If **any** model in the user configuration has `requiresOwnHistory: true`,
  every engine excludes virtual targets, including fallbacks.
- Auto also excludes virtual targets if any model is excluded in the active
  mode, if a recovery-only rule applies outside recovery, or if the profile
  has a cold credits cap and any model declares credits. Shadow applies these
  Auto checks only to its hypothetical choice.

Unrestricted virtual targets can still run. A reported model ID is not proof
of the physical backend or its billing.

## Adjust one turn with a prompt keyword

Use one of these as the first word of a prompt or steering message:

| Start with | Effect |
| --- | --- |
| `morethink` / `lessthink` | Move up or down one supported reasoning level on the selected model. Each configured fallback steps from its own effective level. |
| `highthink` / `lowthink` | Move one eligible tier up or down from the router’s choice, skipping unavailable tiers. |
| `maxthink` / `nothink` | Select the highest or lowest eligible tier. `nothink` does **not** force reasoning off; it uses that tier’s effort. `lessthink` can reach `off` when supported. |

Leading whitespace and capitalization do not matter. The word can end the prompt
or be followed by whitespace or punctuation, except that `-` and `_` are not
delimiters. `MaxThink: trace the issue` works; `please maxthink`, `maxthink-ish`,
`maxthink_fast`, and `maxthinking` do not. The keyword stays in the message.
Ordinary words such as “debug” or “urgent” do not trigger a local routing override.

The starting route is the Table choice, including eligible initial classifier
advice. A control bypasses Auto ranking. A tier control keeps the accepted activity and uses the target
tier’s route for the active mode. If that activity route is unavailable, the
generic route at that tier can qualify, but a different specialization cannot.
Registry, input and context eligibility still apply. A pin or the soft session
budget takes precedence. An explicit session effort override wins over the effort
keywords; a tier keyword can still move and use the destination tier’s override.
If there is no eligible step, the route stays unchanged. Open **Now** in `/router`
to see the outcome, or enable `/router log on` to retain it in the routing log.

The control lasts through validated tool continuations of that turn, without
in-loop classifier route changes. A new user or steering message starts fresh;
background notifications do not activate a keyword. Repeated-failure escalation,
cost recovery and native tool compatibility still apply. The control does not
change fallback order, provider holds, permissions, or saved routing settings.

### Queue one effort step instead

With the router active, use `/router effort up` or `/router effort down`
(**Now → Effort up / Effort down**). This acts like `morethink` or `lessthink`
without adding a word to your prompt. `/router effort` shows the queue;
`/router effort cancel` clears it. A later direction replaces the first.

The next new native user message on the same profile and branch consumes the
step after initial advice. A duplicate dispatch, tool review, notification or
pre-aborted request does not. **Any explicit keyword wins and consumes the
queue**, including a tier keyword. For example, `lessthink` after a queued
`up` steps down once, not down then up. A pin, budget, recovery safeguard,
tier effort override or lack of a supported step can consume it without changing
effort. It does not carry to a later turn. Changing profiles, leaving the
router, successfully reloading or changing branches clears the queue. If
`/router reload` cannot read or parse a config file, it keeps the current
configuration and queue but invalidates pending advice. If the configuration
and live Router model registration stay the same, a running request can still
use its configured fallbacks before output, and a valid tool continuation
keeps its in-use route and effort. A pre-output overflow or transient error
after either reload may require a manual retry rather than Pi's automatic
recovery.

## Configure fallbacks

Add an ordered `fallbacks` list to a tier or activity route in the router
configuration. Use model references registered in Pi, or router model aliases:

```json
{
  "profiles": {
    "auto": {
      "high": {
        "model": "anthropic/claude-opus-5-5",
        "thinking": "high",
        "fallbacks": ["openai-codex/gpt-6.1-sol", "backup/model"]
      }
    }
  }
}
```

Replace these illustrative IDs with models available in your Pi registry. After
editing the router config, run `/router reload`. Put personal routes in
`~/.pi/agent/model-router.json` or project routes in `.pi/model-router.json`.
Select the profile and use
**Routes → Details** to inspect its fallbacks.

The router tries the selected route and then its eligible fallbacks in order
when generation fails before any text, thinking, or tool-call content. The
router does not switch after output or cancellation, or on a recognized
authentication, permission, or invalid-request error. Pi sees the maximum
known capacity of structurally eligible live routes and fallbacks for the
profile; request-specific holds and budgets can further restrict the actual
selection. If every live route has unknown capacity for a field, Pi receives a
numeric placeholder rather than a known limit. When estimated content exceeds
the physical context window, whole older turns can be truncated, including when
Pi auto-compaction is off. The active user turn and tool chain remain; an
oversized active turn can still exceed the target window.

Fallbacks are explicit: models in other tiers or providers are not automatic
fallbacks. Activity cells inherit the generic tier's list unless they specify
their own. An empty list clears it. Explicit `modeRoutes` use their own lists.

### Share a quota hold across models

In your **user** config, give model aliases with the same verified account quota
the same `quotaGroup`:

```json
{
  "models": {
    "work-opus": { "model": "anthropic/claude-opus-5-6", "quotaGroup": "claude-work" },
    "work-sonnet": { "model": "anthropic/claude-sonnet-5-6", "quotaGroup": "claude-work" }
  }
}
```

The group applies to the exact model references, whether a route uses those
references directly or through aliases. Do not group independent accounts. Pi
still owns model registration and credentials.

- `/router holds` identifies a held model by its canonical reference. Shared holds
  hide the quota group name. A confirmed shared quota
  or billing block can hold a group. A model-specific limit, ordinary throttle
  or overload holds only that model. Held attempts are filtered before advice
  and checked again before dispatch. Even a pin can become ineligible.
- Confirmed Codex usage limits and Claude extra-usage exhaustion count as
  quota holds. The router uses the reset time from Codex's retry-in-minutes
  notice when present. If every configured attempt is held, the router reports
  the hold without calling a model.
- A valid reset or `Retry-After` takes precedence. Without timing, capacity
  cooldown starts at 15 seconds and doubles on repeated failures after expiry
  up to 3 minutes; quota starts at 15 minutes and doubles up to 2 hours.
  Unknown reset is a recheck time, not a promise of restored quota. Resolve
  a billing block without timing before reloading.
- The provider registration keeps at most 128 holds in memory. They can be
  recorded even after output, without retrying. Expiry does not trigger a call.
  A successful config reload clears the holds. `/router cache reset`
  does **not** clear these holds or the separate [classifier circuit](classifier-advisor.md#temporary-classifier-outages).

## Understand the result

The route strip shows the model and physical effort that ran, the active
mode and any pin or queued change. Tier bars run from `▂` (micro) to `▂▄▆█`
(high). `ui.statusLine: "detailed"` shows the exact `provider/model`.
A queued edit has a `⏵` and a fault has a `!`; the Quick panel gives the
reason and keeps pending intent separate from the last actual route.

The strip is one row below the editor by default. In fullscreen Pi, click a
▾ to open a second row of choices. Click a mode, pin or one-shot effort
(**Next**) to select it, or click the same ▴ to close. The editor keeps focus.
Click the route to open Quick. On narrow screens the route and leading
markers take priority over the buttons. Run `/router` for any missing action.
In regular mode use the keyboard. Mouse support depends on the terminal.

`/router widget` exchanges the strip for a shorter, host-rendered footer
status. From a hidden or status-only layout it enables the strip. Neither
surface replaces Pi's footer.

Pi's own footer shows the session cost, token counters and context use. The
strip does not repeat them. [Read costs and cache data](#read-costs-and-cache-data)
covers the router's own cost figures.

When the router moves to another model between turns, it writes one line:

```text
Model changed: MiMo V2.6 Flash · high → GLM 5.3 · low · ⏵ pinned
```

A change of effort alone and a pin that keeps the model do not write a line.
Pi can replace this line with the next information line, so use `/router` for
the history.

With the custom provider, Pi's logical `/thinking` selection and saved
assistant-message `thinkingLevel` are not authoritative physical-effort records;
the host can stamp the request's earlier logical level after streaming.
Use router Now, the route strip and the recorded router decision for the routed
effort. [Native wire/server verification](testing/terra-018-acceptance.md#real-openai-generation)
checks this distinction.

## Native inspector

Run **`/router`** for the Quick panel. It shows the last route, pending changes
and the installed version when space permits. At 100 columns or more it adds
context use, catalog generation cost and recent model switches. Click a command
in fullscreen Pi, or use these keys in either terminal mode.

| Key | Action |
| --- | --- |
| **P** | Choose a profile; the change applies immediately. |
| **M**, **I** | Choose a mode or pin and queue it for the next user turn. |
| **E** | Queue or cancel a one-shot effort step. |
| **U**, **D** | Open detailed Usage or Now. |
| **Esc** | Close the panel. In a picker, return to the panel without changing anything. |

Pickers start on the current choice when it is available. For a neighboring
choice, press the shortcut, one arrow key, then Enter. A confirmed change
returns you to the Pi editor.

Use `/router details`, `/router routes`, `/router classifier`, `/router usage` or
`/router settings` to open a detailed tab directly. For durable settings, edit
the [configuration file](#configuration-reference) and run `/router reload`.
Budget, baseline, tier effort and switch policy are file-first; the
`/router settings` advanced editor still supports session overrides.
`/router routes` retains per-cell session edits and `/router classifier`
retains session model, deadline and interval edits. The quick panel does not
edit those fields or write a file.

| Tab | What it shows and controls |
| --- | --- |
| **Now** | Compare the proposed target, selection after checks, Shadow alternative, and delegated model. **Why this route?** expands details. **Candidates** shows the last matrix, costs, rating sources and recent generation times. **Effort up / Effort down / Cancel effort** manage the next user turn. |
| **Routes** | Configured grid and preferred text routes, not generation. **Details** lists activity overrides and fallbacks. **Edit cell** opens the activity/tier, model and effort pickers. **Evidence** shows rating coverage and provenance for the last request. |
| **Classifier** | Selected ID, readiness, context limits, privacy, last operation and retained reliability samples. Edit session model, deadline or review interval, not approval or credentials. |
| **Usage** | Generation mix, effort changes, declared billing, cost coverage, Shadow comparisons and reversals. **Decisions** and **Cache** open branch diagnostics. **Details** includes advisor and HTTP counts. |
| **Settings** | Engine and source, policy, holds and **Reset learning** (confirm with Enter). Pin and session mode selectors; **Advanced** includes baseline, budget, tier effort and switch policy. |

Engine buttons, one-shot effort and learning reset act immediately without
**Apply**. They are not draft edits. Choose **Inherit engine** to remove a
session engine override. Diagnostic command output is abbreviated in the TUI;
open the corresponding tab action for the scrollable view. Use **Back** to return.

Candidates timing uses up to 20 retained successful, single-attempt responses
per physical model and delegated effort for the latest retained profile and
activity. It measures dispatch to completion, not classifier time. Workloads
can differ; the sample count is shown and timing does not affect routing.
Without a known retained activity, timing is unknown.

**Selected** is the engine decision, not confirmation from a server. A fallback
can change the delegated model. If the provider reports a different identity,
Now marks a mismatch (reported ID only when safe to show). Effort is unknown,
cache learning stops for that result and Pi usage cost still counts. A matching
ID does not verify backend identity or served effort either.

The switch trail uses adjacent known generation targets in retained active-branch history.
It does not count advisor-only reviews as generation, join transitions across unknown targets,
or infer a switch before the retained window. It is not a lifetime switching counter.

Use **1–5** to jump to a tab from selectors and actions; digits still edit a focused budget or deadline input. Route pickers keep their own keyboard controls. **Left/Right** switches tabs when the tab bar is focused, or cycles a focused selector value. In Routes, **Details** expands the long activity/fallback listing so the grid stays in view. Open that view directly with `/router details`.

### Routes and pending edits

The grid promotes sparse activity routes without hiding them behind Settings.
The editor labels built-in, inherited and overridden cells, preserves ordered fallbacks,
and can reset a cell to generic inheritance. Confirming an unchanged target does
not erase its capability metadata. Use **Apply routes** or **Discard routes**.

Edits queue for the **next user turn**, not the next tool request. Browsing,
drafting and applying pending routes do not change actual generation or write
configuration files. Compare-and-set validation rejects conflicting edits.
Unlisted cells inherit generic tiers. With activity routing off, the declarations
remain visible but are excluded from selection.

A tier-wide effort override applies to every activity and takes precedence over
cell effort. The editor shows configured and effective values. Clear the tier
override to use the cell effort. Model catalogs are not authentication checks:
generation rechecks input, context and credentials.

```text
Activity ▂     ▂▄    ▂▄▆   ▂▄▆█
code     I     I     I     I
debug    I     I     I     I
explore  I     I     I     I
plan     I     I     I     I
review   I     I     I     I
ops      I     I     I     I
docs     I     I     I     I

B built-in · I inherited · O override · — missing
* draft · + queued for next user turn
```

### Classifier selection and readiness

The Classifier tab explains disabled, unconfigured, unregistered, non-text and
unapproved states. **Eligible to ask** does not attest authentication or guarantee
a call: pins, budgets and single-plan rules still apply. Pi resolves credentials
at request time. See [classifier setup and privacy](classifier-advisor.md).

Left/Right cycles a stable list of registered text classifiers. **None (session)**
stops advice after Apply and the next user turn. Run `/router reload` to restore
file-backed advisor settings. Selecting another model cannot enable advice or
grant profile approval.

Last-operation diagnostics remain visible while history collection is off and
refresh when classification completes, without waiting for generation to finish.
The operation model, source and profile are labeled separately from the current
selection. These are observations, not proof of a new HTTP call on every tool step.

### Usage and logging

Usage separates the profile summary from all-profile branch counts. Missing
prices remain unknown, not free. [Read Shadow comparisons and reversals](evaluation.md#evaluate-a-routing-policy)
with their sample sizes.

Run `/router report` for a shareable summary of the retained branch. It shows
recorded replies, cost coverage, Pi usage estimates and comparable switches
that the catalog estimates were cheaper. It omits model and profile names,
prompts and provider errors. In the TUI it adds a transcript entry, not model
context. The report does not send or copy anything automatically.
History collection off is distinct from no generation. Run `/router log on` to
collect future observations; it does not reconstruct older decisions.
Illustrative profile summary (branch breakdown omitted):

```text
History collection is on · last 50 observations
Profile personal · delegated tiers
$1.24 catalog · 48 replies
6 switches · 3 effort changes
2 replies unpriced: unknown, not free

▂    micro  [█░░░░░░░░░] 4 replies $0.02
▂▄   low    [██░░░░░░░░] 11 replies $0.11
▂▄▆  medium [████░░░░░░] 20 replies $0.71
▂▄▆█ high   [███░░░░░░░] 13 replies $0.40

Same tokens on Opus 5.5: $3.10 vs $1.24 routed
−$1.86 (−60%) · estimate over 46/48 retained decisions (matched single-attempt replies)
Catalog prices, not a bill. Advice excluded.
```

The `Same tokens` lines reprice the same replies on the model you selected
before the router started. Both totals exclude failed decisions, mismatched
models, multiple attempts, missing counters and unknown prices. The routed
summary still includes known costs across attempts. The comparison is an estimate:
another model can write more or fewer tokens, and cache behavior differs. The
lines are missing when that model has no usable price, when no reply has both
tokens and a cost, or when both totals are below half a cent. A placeholder tariff does not establish free generation.

### Keyboard, resize and session scope

With the tab row focused, use Left/Right or **1–5** to change tabs.
Tab/Shift+Tab changes focus. Left/Right or Enter changes a selector value.
Numeric fields use normal text editing. Page Up/Down scrolls. Enter activates
the focused action. The active tab remains labeled when the terminal is too
narrow to show all five names.

In Routes, Enter opens a native selector. Model search uses the Input field,
then Tab moves to the results. Escape returns from a picker to the editor,
then to Routes. From a top-level tab, Escape closes the inspector and discards
unapplied drafts.

Control drafts are shared between Classifier and Settings. **Apply** queues all
changed control fields. **Discard** affects that draft. **Undo** reverses only
unchanged editor-owned control fields. Route drafts use their separate actions.
Nothing writes router configuration files or changes provider authentication.

### Choose a layout

Open **`/router settings`** and press **w** to cycle strip placement, **l**
(lowercase L) to cycle panel layout, or **0** to restore the configured layout.
Leave numeric inputs first. You can also click these labels. Layout changes
take effect immediately and follow the session branch; they do not apply
routing drafts or edit any file. For new sessions, set `ui` in your user or
project file (project keys override matching user keys):

```json
{ "ui": { "placement": "below", "panel": "inline", "statusLine": "compact" } }
```

- **placement**: `below` (default) or `above` the editor, `status` in Pi’s
  footer, or `hidden` for commands only. Custom footers decide how to show status.
- **panel**: `inline` (default) temporarily replaces the editor and restores
  your input on close. `side` floats at the top right; `bottom` floats near
  the bottom center. `auto` uses bottom for Quick and side for the inspector.
  Overlays can cover content. Below 100 terminal columns all panels use inline.
- The inspector keeps its tab, expanded details and drafts when resizing
  between layouts. In fullscreen, click a tab (the single narrow label cycles
  tabs), scroll with the wheel, or click Esc to go back or close. The keyboard
  remains available for every action.

Pin, tier effort and baseline are profile-scoped. The activated mode override is session-wide and survives resume. Cell route edits are session-only
profile overrides. Advisor, deadline, budget, review cadence and switch-cost
policy are session-wide and activate on the next user turn. The mode selector follows that timing too. Activated pins and
effort use branch-safe persistence. Pending edits and baseline/advisor/deadline/
budget/review/switch-policy session overrides reset on reload or replacement.
Use user configuration, or its chezmoi source, for durable settings.

Outside the TUI, inspector tabs return text without inference. Print writes to
stderr, JSON emits a `router-inspector` message, and RPC uses notifications.
`/router status` returns short text. Unlike status and log transcript output,
`decisions`, `candidates`, `cache`, `holds` and `evidence` are transient
notifications in the TUI and write to stderr in print and JSON modes.

Earlier screenshots show Pi/agterm sessions with local synthetic fixtures. Their
models, prices, deadlines and review intervals are illustrative, not recommended
defaults. See [native acceptance and limits](testing/router-observability-015-acceptance.md).

Usage is **not lifetime accounting**. `/router log on` starts collection;
turning it off preserves existing history, and clearing it clears this view.
Classifier calls are deduplicated by local request ID. Attempts and reused decisions are counted separately. Missing costs are unknown, not zero. Do not add these
observations to overlapping host totals.

Cost diagnostics identify Pi usage estimates and their coverage. Pi's effective
registry/SDK/custom tariffs can differ from public list prices, invoices or
subscription quotas. Unreported attempts make totals incomplete; zero or missing
tariffs are unknown, not evidence of free generation.

Settings have separate evidence levels: configured/requested, selected after
mode/capability mapping, and delegated to Pi. Retained diagnostics can also show
the SDK message's thinking level; Pi can stamp it locally, so it is not a
backend-reported served effort. The router does not observe the transmitted or
served effort and labels them unknown. Routing observations are not business
task completions; task acceptance remains external.

The session gauge uses **recorded catalog cost**, not an invoice or precise
remaining allowance. Missing reports can leave it partial. The fill stops at
100%, while the percentage can exceed 100%. No budget means no percentage.
Advisor charges are excluded; the budget is not a hard cap.

See also the earlier [Signal Panel captures](testing/signal-panel-acceptance.md).

## Choose a routing mode

All three engines support these modes: `cost`, `balanced` (default) and `quality`.
Use `/router mode` for a next-request change, or the Settings selector for a queued next-user-message change.
See [routing modes](routing-modes.md) for the complete preference table, controls, precedence, policy tuning and recovery.

### Repeated tool failures

In one user turn, the same tool can fail twice with the same output, with a
successful `edit` or `write` between the failures. Then the router routes at
least one tier above the route that failed, even if a background review
recommends a lower tier. This starts at the next request and lasts for `escalationHoldTurns` more user turns. It applies in every mode,
`balanced` included. Ordinary tier escalation does not apply at `high`, with a pin, or on a Google
thought-signature continuation. The log shows reason `escalation` and
`escalated from <tier>`.

A validated cost-transformed high route can instead restore its balanced high cell. See [cost recovery](routing-modes.md#recover-from-a-failing-cost-route).

The hold belongs to the failing turn's user message. It ends early if
compaction removes that message, and it does not apply on another branch.
The hold is not saved, so reload and resume end it.
The match ignores tool arguments and digits. Two unrelated failures of the same
tool with the same message, with an edit between, also escalate.

Escalation cannot be turned off. To limit it to the rest of the failing turn
in every mode, set the hold to 0 in the switch policy and in both mode patches.
The other mode values stay:

```json
{
  "switchPolicy": { "escalationHoldTurns": 0 },
  "modes": {
    "cost": { "policy": { "escalationHoldTurns": 0 } },
    "quality": { "policy": { "escalationHoldTurns": 0 } }
  }
}
```

## Take control

```mermaid
flowchart LR
    Auto["Automatic selection"] -->|"pin high"| Pin["Pinned high tier"]
    Pin -->|"pin auto"| Auto
    Auto -->|"off"| Off["Previous non-router model"]
    Pin -->|"off"| Off
    classDef policy fill:#dbeafe,stroke:#2563eb,color:#0f172a
    classDef generation fill:#dcfce7,stroke:#15803d,color:#14532d
    class Auto,Pin policy
    class Off generation
```

- Run `/router pin high` to restrict selection to high.
- Run `/router pin auto` to clear the pin.
- Run `/router off` to return to the previous non-router model.

`/router profile auto` selects a profile, `/router pin auto` clears a pin, and
`/router engine auto` selects the Auto engine. These are independent.
An ineligible pin produces an error. The router does not substitute another tier.
A pin to a tier whose context window is too small for the conversation keeps that tier; old turns are truncated.

An effort override applies to every tier in the active profile.
Each model maps the override to a supported level. By default, `off` can map up to `minimal`. With [`effortPolicy: "table"`](routing-modes.md#use-the-table-without-automatic-mode-transforms), mapping only goes down, so a model that does not support `off` is ineligible at `off`. The confirmation names each tier that runs at another level.
Pi's thinking selector, such as Shift+Tab, sets the same override.
The thinking level that Pi applies when you switch models does not.
An override that removes every eligible route produces an error without a partial configuration change.
Use `/router thinking auto` to clear the override.

## Common problems

| Symptom                                             | Action                                                                                                                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No eligible route                                   | Check `/model`, input and effort support, `/router holds`, history isolation and Auto restrictions.                                     |
| The baseline handles every request                  | Check classifier readiness, pin, budget and eligible candidates. Auto needs fresh advice to rank.                                                                                         |
| Classifier does not run                             | Check registration, credentials, `advisor.enabled` and the active profile's exact approval. See [classifier troubleshooting](classifier-advisor.md#troubleshooting). |
| Usage shows zero decisions                          | Run `/router log on`, then send a new request. Collection was off or history is empty; this is not a generation count.                                               |
| Old Jev/Clef configuration stopped selecting models | Replace retired settings with `advisor`; see [migration](#from-011x-to-012x).                                                                                        |
| Old behavior after a provider extension change      | Run `/reload` or start a new Pi session; `/router reload` only reloads router configuration.                                                                         |
| Provider context overflow                           | Reduce the active context. Text estimates cannot guarantee that images or a large tool turn fit.                                                                     |

## Command reference

| Command                                           | Action                                                                                       |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `/router`                                         | Open Now, or return text outside TUI.                                                        |
| `/router routes`                                  | Open the configured route grid and per-cell editor.                                          |
| `/router classifier`                              | Open classifier readiness, selection and last-operation diagnostics.                         |
| `/router usage`                                   | Inspect retained decisions and catalog costs.                                                |
| `/router report`                                  | Summarize retained branch usage without model names, prompts or errors. |
| `/router details` | Open the detailed Now tab. |
| `/router settings` | Inspect and edit advanced session controls in the TUI. |
| `/router status`                                  | Show status. In the TUI it is a transcript entry, not sent to the model.                     |
| `/router profile <name>`                          | Select a profile and enable the router.                                                      |
| `/router off`                                     | Restore the previous non-router model.                                                       |
| `/router pin <tier\|auto>`                        | Pin a tier or return to automatic selection.                                                 |
| `/router thinking <level\|auto>`                  | Override effort for the profile or clear the override.                                       |
| `/router mode [cost\|balanced\|quality\|default]` | Show the routing mode, set a session override, or clear it.                                  |
| `/router engine [table\|shadow\|auto\|default]` | Show the engine and source, set a runtime override or clear it. |
| `/router effort [up\|down\|cancel]` | Show, replace or clear the next-user-turn effort step. |
| `/router decisions` | Show retained decisions and separate review observations. |
| `/router candidates` | Inspect the last request's eligible cells and engine choices. |
| `/router evidence` | Inspect ratings and missing evidence for that matrix. |
| `/router cache [reset]` | Inspect cache estimates or reset local learning, reviews and replay. |
| `/router holds` | Show active generation provider holds. |
| `/router replay export <path>` | Export local captures to a new file while logging is on. |
| `/router log [on\|off\|clear]`                    | Show recent decisions (a transcript entry in the TUI), control collection, or clear history. |
| `/router widget`                                  | Toggle the status widget.                                                                    |
| `/router reload`                                  | Reload router configuration, not Pi provider extensions.                                     |
| `/router help`                                    | Show command help.                                                                           |

Per-tier effort can be set in the profile configuration or as a session override in the inspector.
The old bare profile shorthand returns a migration hint without switching. Use
explicit `profile <name>`, including profiles whose names match commands.

## Configuration reference

| File                                  | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.pi/agent/model-router.json`       | User configuration and external-advisor approval. A custom Pi agent directory changes this location.                                                                                                                                                                                                                                                                                                                                                                             |
| `.pi/model-router.json`               | Project routes (`profiles.<name>` tier and activity cells, `baselineTier`), `activityRouting`, `ui` and `mode`. Other keys are ignored with a warning, including model aliases, `engine`, `coldCreditCapUsd`, `switchPolicy`, `modes`, `maxSessionBudget`, `debug` and all advisor settings. Project routes can still name any registered model, replace a same-named user profile's routes and set route capabilities; use project files only from repositories you trust. You can keep this file out of Git. |
| `~/.pi/agent/models.json`             | Pi-owned model and credential configuration, not router aliases or classifier approval.                                                                                                                                                                                                                                                                                                                                                                                          |
| `~/.pi/agent/extensions/`             | Optional Pi provider/catalog extensions. Changes require `/reload`.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `~/.pi/agent/model-router-state.json` | Last selected profile. The extension manages this file.                                                                                                                                                                                                                                                                                                                                                                                                                          |

CAUTION: Keep credentials out of Git. Selected conversation text can contain secrets even with bounded advisor context.

A profile needs at least one generic or activity tier. A partial profile is valid.
Profile names must be nonempty, contain no whitespace and not be `__proto__`.
Command names such as `usage` are valid profiles: use `/router profile usage`.
The router filters unavailable models and unsupported input before selection. An unsupported effort normally maps to the nearest higher supported level, then lower. Set [`effortPolicy: "table"`](routing-modes.md#use-the-table-without-automatic-mode-transforms) on a user profile to round down only and disable automatic mode transforms.
`off` or `minimal` at `low`, `medium` or `high` disables that tier with a warning, unless the model is declared `reasoning: false`. `micro` can use `off`.
`baselineTier` prefers a configured tier. Without it, the preference is `medium`, `high`, `low`, then `micro`.
The [complete example](../model-router.example.json) shows aliases, tier/activity routes and classifier approval. Its advisor starts disabled; follow [classifier setup](classifier-advisor.md#configure-a-model) before enabling it.

| Field                                 | Behavior                                                                                                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `profiles.<name>.activityPreset`      | User-only `"auto"` by default. `"off"` disables automatic activity/mode defaults while retaining explicit activity routes and legacy tier-mode transforms. [Tuning and precedence](activity-routing.md).                       |
| `activityRouting`                     | `"on"` by default; `"off"` excludes activity overrides entirely. Independent of the Shadow engine.                                                                                                            |
| `maxSessionBudget`                    | Soft threshold for reported generation cost. Unpinned requests skip advisors and prefer eligible medium-or-lower tiers after this threshold.                                                                                   |
| `advisor`                             | User-only Pi classifier model, approval, bounded context, deadline, probability settings and in-loop review interval. See [classifier setup](classifier-advisor.md).                                                           |
| `advisor.reviewEveryRequests`         | Run a nonblocking classifier review every N valid tool-loop requests (default 4); 0 disables. A result applies only to the immediately following request.                                                                      |
| `switchPolicy.horizonRequests`        | Cost-comparison horizon, 1–20 requests (default 5).                                                                                                                                                                            |
| `switchPolicy.costSensitivity`        | 0 is opportunistic (accepts a larger estimated premium); 1 allows no estimated premium unless strong advice overrides. Default 0.5.                                                                                                  |
| `switchPolicy.escalationHoldTurns`    | User turns after the failing turn that keep a [repeated-failure escalation](#repeated-tool-failures), 0–20 (default 2). 0 limits it to the failing turn. `cost` and `quality` replace it unless `modes.<mode>.policy` sets it. |
| `profiles.<name>.switchPolicy`        | User-only partial policy override. See [policy precedence](routing-modes.md#tune-switching-policy).                                                                                                                            |
| `profiles.<name>.notificationTypes`   | User-only exact native custom-message types treated as progress, not new goals. See [notification recognition](classifier-advisor.md#goals-steering-and-notifications).                                                        |
| `profiles.<name>.engine` | User-only `table` (default), `shadow` or `auto`. [Setup, cold credit cap and exact model metadata](#try-shadow-then-auto). |
| `switchPolicy.stability` | Optional movement checks. [Defaults, vote, mass and dwell limits](routing-modes.md#when-a-proposed-move-waits). |
| `switchPolicy.returnRule` | `off`, `shadow` or `apply`. When omitted, long-horizon return cost is estimate-only and Auto applies the known short scenario. Explicit `shadow` does not apply the short scenario. [Return scenarios](#read-costs-and-cache-data). |
| `profiles.<name>.mode`                | Routing mode for the profile: `cost`, `balanced` or `quality`. See [routing modes](#choose-a-routing-mode).                                                                                                                    |
| `modes.<mode>.policy`                 | Switch-policy values for one mode, which replace the built-in mode values.                                                                                                                                                     |
| `switchPolicy.strongAdviceConfidence` | Minimum relevant classifier confidence that can override estimated switch cost. Default 0.9. Tier and activity confidence are independent.                                                                                     |
| `models`                              | Aliases with a `model` reference, optional `contextWindow`/`maxTokens`, and exact `effortCacheSharing: shared\|separate\|unknown` metadata. Omitted metadata means unknown.                                                    |
| `ui.placement` | `below` (default), `above`, `status` or `hidden`. [Choose a layout](#choose-a-layout). |
| `ui.panel` | `inline` (default), `side`, `bottom` or `auto`. [Choose a layout](#choose-a-layout). |
| `ui.statusLine`                       | `compact` by default. `detailed` uses the provider/model reference instead of a short name.                                                                                              |

`maxSessionBudget` and model capacities must be positive, finite numbers. Invalid values are ignored with a warning.
The budget is not a spending cap. It excludes advisor costs, and a pin takes priority.
Without an eligible lower tier, the budget policy keeps an eligible baseline.
The initial classifier deadline defaults to 10 seconds. An unavailable model, rejected answer, timeout or provider error on initial selection uses the local baseline; a failed background review keeps the eligible incumbent. Profile approval is required for the exact configured classifier model.

## Activity routes

Recognized OpenAI and Claude profiles now receive complete built-in activity presets.
Existing profiles activate them on reload. Your explicit activity cells keep their generic inheritance and take priority.

Start with [activity routing: defaults and tuning](activity-routing.md).
It covers the complete matrices, recognition, migration, per-cell changes, reset, opt-out and troubleshooting.
The native Routes editor can try changes without editing files.

## Read costs and cache data

With history collection enabled, `/router log` can show:

- Input, output, cache-read, and cache-write tokens for the last terminal attempt.
- The model transition and the total attempt count.
- Reported catalog cost across attempts, with failed attempts included.
- Hypothetical stay/switch prices for the same measured tokens.

An attempt without terminal usage makes the request total unknown. The session total still includes known costs.
Zero placeholder tariffs do not establish free generation.
Catalog prices do not establish subscription charges.

Pi's reported usage costs are distinct from hypothetical prices and your
billing declaration. Usage groups multi-attempt or mismatched costs under
unknown billing rather than assigning the full cost to one plan. A known zero
is distinct from missing usage. Classifier costs are separate. Profile and
branch totals can overlap: do not add them to each other or to Pi's footer.

The router holds no price list. Prices come from Pi's model catalog, and the
router reports them as Pi gives them. A catalog price that differs from the
provider's page is a catalog issue: report it to Pi. Historical examples:
Sonnet 5.5 cache reads are listed at $0.20 per million tokens, where Anthropic's page
says $0.10, and DeepSeek is listed at its peak price, so off-peak use reads twice as costly
as billed (checked on 2026-11-04).

### Compare a switch with staying

`/router candidates` shows scenario prices, not the amount charged. Pi's
request-wide tariff uses total prompt tokens (input + reads + writes) and
includes output. The scenario repeats a fixed-size request for
`switchPolicy.horizonRequests` (default 5). It uses the last comparable output
volume, or zero without one. Relative output scaling requires ratings from the
same evidence origin, source and date with both scales present. A first-turn
estimate can therefore miss substantial output cost.

Ranking uses the upper cost estimate. To establish payback, the switch must
beat even the cheaper stay scenario. For example, suppose staying costs
$0.150–$1.350 and switching costs $0.195. The conservative difference is
+$0.045, not a saving of $1.155. Missing tariffs cannot establish payback.

- **First**, **later** and **horizon** deltas are switch minus stay. Negative
  is cheaper in that scenario. For a positive first delta and negative later
  delta, payback takes `ceil(first / -later)` additional requests. Otherwise a
  first premium has no finite payback. No first premium means zero additional
  requests, not necessarily a cheaper horizon.
- The **write premium** compares writes with reads. Estimated cache loss also
  compares misses with reads. These can overlap; never add them together.
  Expiry, lookback and model/effort changes are possible causes, not proof.
- `switchPolicy.returnRule` concerns coming **back** to the current model. For
  separate scopes with estimated reads, a horizon beyond the current model's
  declared lookback can imply lost reads on return. `shadow` shows that
  additional penalty without applying it; `apply` includes it once in switch
  cost; `off` skips it. A request count does not predict elapsed time.
  This option is independent of the Shadow engine. With fresh accepted
  `verify` or `report` phase evidence, Auto also checks an optional move
  against a one-request-away-and-back scenario by default. An unknown return
  estimate cannot establish payback. If the first proposal fails that check,
  Auto can select another equally qualified eligible route that passes it;
  normal ranking orders the passing alternatives. Explicit `off` or `shadow`
  does not apply that short scenario; `apply` does. This is a catalog scenario, not a prediction
  of task length, cache retention or actual savings.

### Price notice on a manual model change

In the TUI, choosing or cycling to a physical model can show one catalog
estimate when the same context would cost at least $0.10 more and at least
25% more on cold input. The line shows the first cold input cost and a
same-size read-to-miss range for later requests. It excludes output, plan
charges and cache-hit guarantees. The notice needs a known context size and
comparable prices; it does not block the switch.

### Declare cache assumptions

Set `models.<alias>.cache` only for an exact backend you understand. This
changes local estimates, **not** Pi cache keys, retention or provider settings.

| `cache.mode` | Price assumption |
| --- | --- |
| `disabled` | Regular input on every request. Pi retention `none` forces this. |
| `automatic` | Discounted reads, ordinary input for misses; no explicit write premium. |
| `explicit` | Reads for reused prefix, writes for new prefix, no double counting as ordinary input. |
| `unknown` (default) | Bound estimates by full reuse and full miss. Rank using the higher scenario, not an assumed cache hit. |

Optional `lifetimeMs` (1–31,536,000,000) can shorten Pi's public retention
lifetime. `lookbackRequests` (0–10,000) limits intervening successful requests,
not age. `/router cache` separates the two. The router tracks at most 64
provider/model/effort scopes per runtime. Set `effortCacheSharing: "shared"`
only if you know effort levels reuse a prefix. `separate` or `unknown` (default)
keeps separate observations. Sharing never makes reasoning free.

Reuse is bounded by prior and current prefix sizes. After three comparable
samples in an age/distance group, the estimate uses a decaying read share.
Before then, a recent unexpired prefix with known lifetime can count as fully
reusable; unknown lifetime alone gives no first-request reuse. For known
cache modes that allow reads, later requests assume full reuse without a
learned rate. These are scenarios, not provider cache inspection.

When Pi requests one-hour Anthropic caching, projected writes use Pi's
one-hour tariff. Measured costs use Pi's reported token buckets; the
projection is not evidence that the backend accepted that lifetime.

**Table compatibility:** Without a cache declaration on either model, explicit
`returnRule`, or disabled or supported one-hour Pi retention, the Table review
check retains the cold-first estimate. It prices staying and later requests using the previous
read-plus-write share (all reads if absent). Same-model effort changes marked
`shared` have no rebuild premium; unknown sharing does not block them. Missing
prices do not block this cost check. Strong relevant advice can override it.
Auto's [movement checks](routing-modes.md#when-a-proposed-move-waits) are
separate. The [evaluation](evaluation.md) distinguishes these estimates from
observations and the older all-read/all-new diagnostic.

## Export a decision replay

1. In a trusted working directory, run `/router log on`. Generate successful
   replies on the current branch. Check the capture count in `/router decisions`.
2. While collection is still on, run `/router replay export ./trace.json`.
   Use a new path without spaces in a private directory outside version control.
   Relative paths use Pi's working directory. Empty captures, existing files
   and destination symlinks fail. The router requests file mode `0600`.
3. From a source checkout with locked dependencies, use the [offline comparison](testing/router-replay.md)
   with the exported path. The tools are not part of the installed extension.

The format-1 buffer keeps at most 128 successful decisions in memory, separate
from the retained history. It uses local IDs, numbers, flags and fixed labels,
not prompts, model names, credentials or tool output. Prices, patterns and
policy can still be sensitive. **Do not publish real traces.** Export before
changing engine, mode or configuration, clearing or disabling logs, resetting
learning, compacting, navigating branches or closing Pi. These can discard
captures; resuming history does not restore them. Exported files remain on disk.

Replay compares one step at a time against the same recorded inputs. It cannot
simulate another model's later answers, reconstruct excluded routes or measure
quality, savings or actual billing.

## Sessions and history

A session engine override applies across profile switches and `/router reload`.
Change it between requests: switching while advice is pending can abort that request.
It is **not saved**: native branch navigation, session replacement and restart
clear it. `default` inherits the active profile, then Table. This differs from
`/router mode`, whose activated override survives resume.

`/router cache reset` or **Settings → Reset learning → Confirm reset** clears
local cache estimates, movement votes and dwell, pending reviews, live engine
details and replay. Changing the session engine choice also resets these.
Neither clears server caches, provider holds, retained history or costs.
Learning uses current successful results only; history cuts, context truncation,
compaction, changed policy or an identity mismatch can invalidate it. It is not
restored on resume. `/router log clear` clears retained history and replay, not
the latest decision, earlier Pi session entries or the budget counter.

On `/tree`, Pi keeps the active model. The router restores pins, effort and mode
overrides, accumulated cost, logging, layout preferences and recent decisions
from the destination branch. Without a matching snapshot it uses defaults.
A mode override survives resume, not `/new`. Adaptive switch session overrides
reset on reload or session replacement; put durable policy in configuration.
Debug collection retains the last 50 generation/review observations. Usage separates generation decisions from terminal classifier diagnostics and deduplicates classifier IDs, including reviews that expired or did not apply. Turning collection off preserves existing history and the latest decision.

An explicit startup `--model` takes priority. A fresh SDK session keeps its
creator's non-router model. On startup or resume, if the latest model change
selected the router and Pi supplies the physical model of a later assistant
reply, the router restores the saved profile. Pi does not expose whether that
same physical model was explicitly supplied by an SDK creator; those cases are
indistinguishable and restore the router. A different SDK-selected model or a
later non-router model change stays selected. Reload keeps an active non-router
model.
When Pi starts on the router provider, a resumed branch uses its saved profile;
a new session uses the last profile.
A restored router snapshot does not restore a server cache.
New snapshots are bound to the native session ID. A fresh fork does not restore
foreign-owner controls, costs or decisions. Native `/reload`, replacement and
changed router configuration abort old routing requests and reset route caches.
A failed or unchanged `/router reload` cancels pending advice while preserving
a valid in-flight physical reply and continuation. Late completions cannot
update a replacement owner.

Fresh SDK sessions must create their own router extension factory/runtime.
Native pi-subagents auto-integration and inherited shared-provider runtimes are
not supported; SDK isolation is not proof of inherited policy enforcement.
See the [required upstream contract](architecture.md#native-child-integration-boundary).

## Migration

### Upgrade to 0.26 or roll back

1. Back up the user file. Restart Pi after updating the extension. Older
   snapshots do not need new observation fields. No classifier approval or
   engine migration is required: Table and the existing mode remain the defaults
   for unchanged profiles. Verify with `/router status` and `/router routes`.
2. Even on Table, classifier text now gets best-effort masking, transient
   outages can pause advice, held attempts can disappear before classification,
   and provider mismatches limit effort and cache attribution. Review [classifier
   privacy](classifier-advisor.md#privacy) and [holds](#share-a-quota-hold-across-models).
3. To stop Auto now, use `/router engine table`. To remove opt-ins, restore
   the backed-up file or remove `engine`, `coldCreditCapUsd`, new model metadata
   (`billing`, `autoUse`, `capability`, `evidence`, `cache`, `requiresOwnHistory`)
   and new switch fields (`stability`, `minDwellRequests`, `upgradeVotes`,
   `downgradeVotes`, `downgradeMass`, `returnRule`) from all policy layers.
   Undo any new advisor enablement and approvals separately. Run `/router reload`,
   `/router engine default` and check `/router status` before another request.
4. For a package downgrade, restore compatible configuration **before** loading
   the previous version; older versions can reject or ignore new keys. Restart
   Pi on Table in a fresh session. Do not rely on an older version to enforce
   isolation, billing restrictions or masking. Remove routes that depend on them.

### From 0.17.x to 0.18.0

Before upgrading, set `profiles.<name>.activityPreset: "off"` if you do not want
new automatic defaults. Otherwise recognized OpenAI activities introduce Terra
and model-first mode preferences on reload; spending and physical targets can change.
Generic declarations and explicit activity cells remain user-owned.
Only a generic ladder matching the new example gets automatic generic mode alternatives.
See [the exact ownership and precedence](routing-modes.md#openai-default-preferences).

Restart Pi or run `/reload` after updating the package. `/router reload` only
reloads configuration. Check Routes and your exact provider's live catalog;
registration under another provider does not grant access.
No classifier consent, permission boundary or fallback provider is added.

### From 0.15.x to 0.16.0

Restart Pi after upgrading. Configuration without `mode` routes as before
(`balanced`). Check these changes:

1. **Project files (security fix).** `.pi/model-router.json` can now set only
   routes, `activityRouting`, `ui` and `mode`. Model aliases, `switchPolicy`,
   `modes`, `maxSessionBudget`, `debug` and other keys are ignored with a
   warning. Move them to the user file if you need them. Before 0.16.0, the router
   allowed a cloned repository to change these settings. Project routes can still
   name any registered model and set route capabilities such as
   `reasoning: false`. Open project files only from repositories you trust.
2. **Thinking floor.** `off` or `minimal` at `low`, `medium` or `high` now
   disables that tier with a warning, unless the model is declared
   `reasoning: false`. Use `low` or higher, or move the route to `micro`.
3. **Escalation in `balanced`.** A [repeated tool failure](#repeated-tool-failures)
   now raises the route one tier for two more user turns. To limit it to the
   rest of the failing turn, [set the hold to 0](#repeated-tool-failures) in
   `switchPolicy` and in the `cost` and `quality` mode patches.
4. **Saved sessions.** A session saved by 0.15 restores without a mode override.

### From 0.14.x to 0.15.0

Restart Pi after upgrading so the new inspector and commands load.
No routing-policy or configuration-format migration is required.
Use the new Routes and Classifier tabs instead of looking for those controls
under Settings → Advanced. Existing pins and exact classifier approvals remain.
Run `/router log on` if the resumed session had collection off.

### From 0.10.x to 0.11.0

1. After upgrading, restart Pi. Replace `/router-ui` and `/router-ui now` with
   `/router`; use `/router usage` for usage and `/router settings` for both old
   Routing and Classifier sections. The removed command no longer opens a UI.
2. Replace `/router auto` (or another bare profile) with `/router profile auto`.
   Old shorthand gives a migration hint instead of switching. Command-named
   profiles stay accessible through the explicit profile argument.
3. Use `/router status` for the short text summary. New sessions show the strip
   by default; restored sessions retain their widget preference. Use
   `/router widget` for a quiet footer instead. Cache/probability diagnostics remain in `/router log`.

The generic classifier migration is documented below.

CAUTION: Do not load this fork and the upstream extension together. Both register the `router` provider.

```sh
pi remove npm:@yeliu84/pi-model-router
pi install npm:@alexeiled/pi-model-router
```

If a manifest loads the upstream extension, remove that entry instead.
Deprecated `rules` and `phaseBias` produce a warning but have no routing effect.

## From 0.11.x to 0.12.x

The advisor now uses Pi's public `modelRegistry.classify()` operation.
Legacy Jev, Cloudflare and chat-classifier settings are not migrated automatically.
A file containing old settings can load without enabling any classifier.

1. Remove the retired provider-specific settings, including profile-level Jev opt-ins.
2. Configure credentials in Pi. Do not move keys or endpoints into `advisor`.
3. Set user-level `advisor.enabled: true` and an exact `advisor.model` reference.
4. Add that same reference to each intended profile's `advisor.models` approval list.
5. Use `/reload` after installing a provider extension, or `/router reload` for configuration-only changes.
6. Run `/router log on`, send a new request and inspect the recorded decision.

See [supported classifier models and complete setup](classifier-advisor.md).
Registration, enablement and profile approval are three separate requirements.
