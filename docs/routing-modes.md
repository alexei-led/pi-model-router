# Routing modes

**Activity says what the work is. Tier says how demanding it is. Mode adjusts the preferred model and effort.**

Keep `balanced` for normal use. Choose `cost` for a cheaper starting route,
or `quality` for a stronger preferred model/effort pair.
These names describe policy, not measured quality or a spending guarantee.

A mode is **not** an engine. [Table, Shadow and Auto](user-guide.md#try-shadow-then-auto)
all start from the same mode preferences. Auto can then rank different cells
and applies your model's `autoUse` rule for that mode. A project can select a
mode, not an engine or the restrictions. An explicit `effortPolicy: "table"`
controls mapping within cells and does not force the Table engine.

## OpenAI default preferences

With the new example ladder, the generic preferences are:

| Tier   | cost           | balanced       | quality        |
| ------ | -------------- | -------------- | -------------- |
| micro  | Luna / off     | Luna / off     | Luna / off     |
| low    | Luna / medium  | Luna / high    | Terra / medium |
| medium | Terra / medium | Terra / medium | Sol / medium   |
| high   | Terra / xhigh  | Sol / medium   | Sol / high     |

Luna is `gpt-6-luna`, Terra is `gpt-6.1-terra`, and Sol is `gpt-6.2-sol`.
The exact configured provider ID is preserved. Availability under one provider
does not establish availability under another.

Built-in activities use the same low row. Medium/balanced and medium/cost
use Terra/high for code, Sol/medium for plan/review, and Terra/medium for
debug/explore/docs/ops. Medium/quality uses Sol/high for code/debug/plan/review,
otherwise Sol/medium. Built-in high activity cells use the generic high row
above, except cost keeps Terra/medium for explore, docs and ops.
Existing micro activity pairs stay unchanged.
The [generated mode table](mode-preferences.md) lists every activity cell.

These are **model-first, mode-aware defaults**, not the old effort-first quality
transform. They apply only to default-owned cells:

- Recognized OpenAI built-in activity cells receive the new preferences on reload.
- Generic cells receive them only with `activityPreset: "auto"` and a homogeneous
  profile whose entire configured generic ladder matches the balanced example
  above, after alias resolution. Partial matching ladders are supported; they
  can introduce a preferred model not named in another tier.
- Generic declarations are not rewritten. An old/custom ladder keeps its
  generic mode transform. If your otherwise matching ladder still declares
  Sol/high in the high tier, change it to Sol/medium to adopt the new generic
  mode preferences. Explicit activity cells, including thinking-only
  cells, never receive built-in mode alternatives. `null` uses the generic cell.
  Session cell edits remove built-in alternatives from that cell.
- `activityPreset: "off"` disables all automatic activity/mode defaults,
  including generic alternatives. `activityRouting: "off"` excludes activity
  cells only; a matching generic ladder can still use its mode defaults.

A preferred primary must support the input, fit the request and have a supported
mapped effort. Cost model changes also require positive catalog prices proving
a cheaper input rate. The configured primary's registry price can supply that
comparison even when the primary cannot serve the input; only the preferred
target must be input-eligible. Missing/zero prices are not evidence of a cheaper model.
If a preference is ineligible, use the eligible legacy transform below, then
the configured pair. This selection adds no implicit generation fallback or retry.

### Use the table without automatic mode transforms

Set `"effortPolicy": "table"` inside a profile in your user
`model-router.json`. The router still selects a tier and activity, but takes
the model and effort together from the selected cell. Cost and quality use an
eligible explicit mode row or built-in mode preference; if neither applies,
they keep the base cell. They do not invent an effort step or borrow another
tier's pair. Set `"activityPreset": "off"` to use only your own cells.

If the selected model doesn't support the requested effort, the router uses
the highest supported lower effort. If there is none, that model is ineligible
for the cell. Each declared fallback maps the cell's request against its own
capabilities, not the primary model's mapped effort. For example, a switch from
Luna at `max` to an Opus cell set to `high` requests `high` on Opus.

Pins, deliberate session effort overrides, the soft budget, and tool-failure
tier escalation still apply. An escalation selects another already-configured
pair; it does not raise an effort setting inside a cell.

### Custom and non-OpenAI cells (default policy)

| Mode       | Legacy transform                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `cost`     | Use the next lower tier's model when its input price is lower and its context fits. Otherwise lower effort one step, not below `low`.    |
| `balanced` | Keep the configured pair.                                                                                                                |
| `quality`  | Raise effort one step. If no higher supported effort exists, try the next tier's route. Do not use a high-source tier lever over budget. |

Anthropic presets and arbitrary/custom/mixed providers retain this behavior;
the router never inserts Terra into them. The built-in Anthropic high activity
cells use Opus/medium in balanced, so quality steps to Opus/high when
supported. For exact `claude-haiku-5-5`, automatic
quality keeps high rather than promoting it to xhigh; only medium ops can promote
high to xhigh. Explicit higher efforts, pins and effort overrides remain valid.
This preference does not apply to other models or provider effort enums.
Quality does not intentionally lower an eligible balanced route's effort on the same model.
Quality does not automatically step up to `max` except for DeepSeek, GLM,
Kimi and MiniMax. If the step maps to `max` on another model, quality tries
the next tier instead. An explicitly set `max` remains valid.

Declared next-tier routes, not prices, determine quality model upgrades; prices
only establish cheaper cost-mode alternatives.

The soft budget filters logical tiers and skips advisors, not physical models
or prices. A normalized medium Sol cell can remain eligible over budget even
when high also names Sol. This is not a physical-model price ceiling.

Automatic mode transforms leave `micro` unchanged; explicit `modeRoutes` can override it.
A pin uses its generic configured tier and bypasses the mode.
A tier-wide effort override also bypasses that tier's mode transform.
Missing or zero prices do not prove that another model is cheaper.

For example, with the built-in OpenAI preset, `medium + debug` prefers:

```text
cost      → gpt-6.1-terra / medium
balanced  → gpt-6.1-terra / medium
quality   → gpt-6.2-sol / high
```

This example requires available targets, usable prices for cost and fitting context.
Defaults and custom transforms follow the ownership rules above.
The [decision matrix](decision-matrix.md) also covers pins, budgets, escalation and explicit overrides.

### Explicit mode targets

A tier or activity cell can set `modeRoutes.cost` and `modeRoutes.quality` to
complete model/effort declarations. The cell itself remains the balanced route.
Each target resolves its own model alias and optional `fallbacks`; it does not
inherit capability metadata or fallbacks from the balanced model. Sparse activity
cells inherit generic mode targets. Project and activity overrides merge targets
per mode and fields within a target; an explicit fallback list replaces that list.
Set a mode target to `null` to remove the inherited target.

```json
{
  "model": "valar/moonshotai/Kimi-K3.1-Pro",
  "thinking": "high",
  "modeRoutes": {
    "cost": { "model": "valar/deepseek-ai/DeepSeek-V4.1-Flash-1017", "thinking": "high" },
    "quality": { "model": "openai-codex-work/gpt-6.2-sol", "thinking": "high" }
  }
}
```

Explicit targets are operator policy: cost targets do not require catalog price
proof and can cost more. If a target is unavailable, incompatible, or exceeds
context, the router uses its normal mode transform and then the configured pair.
Pins and tier-wide effort overrides bypass the target. The soft budget filters
logical tiers, not physical model cost. It is not a spending ceiling.

## Change this session

Use the command for the **next request**, including a subsequent tool-loop request:

```text
/router mode cost
/router mode balanced
/router mode quality
/router mode default
```

`default` removes the session override. It does not force balanced.
Run `/router mode` or `/router status` to see the effective mode and its source.
A resumed session retains an activated override. `/new` starts without one.

### Use Settings instead

1. Open `/router settings`.
2. Move to **Session mode**, beside **Pin tier**.
3. Choose `cost`, `balanced`, `quality` or `inherit (project/profile)`.
4. Choose **Apply**.
5. Close the inspector and send a new user message.

**Applying a mode draft queues it for the next user message.** Engine buttons and Reset learning are separate, immediate actions.
Consumed steering and queued follow-up user messages also activate pending settings.
Queued-but-unconsumed input and ordinary tool results do not.
Use `/router mode` when you want next-request activation instead.
**Undo** reverses unchanged editor-owned controls. A concurrent command change rejects a stale queued mode.
Only the activated session override is persisted. Drafts and queued changes are not saved.
Nothing writes configuration files or changes provider credentials.

## Set a durable default

For one user-level profile, merge this fragment into `~/.pi/agent/model-router.json`:

```json
{
  "profiles": {
    "auto": {
      "mode": "quality"
    }
  }
}
```

Replace `auto` with your profile name. Keep its existing tier declarations.
Run `/router reload` after editing that file.

For a project, put this in `.pi/model-router.json`:

```json
{ "mode": "cost" }
```

The first configured layer wins:

1. Activated session override.
2. Project top-level `mode`.
3. User profile `mode`.
4. `balanced`.

A top-level `mode` in the user file is ignored with a warning.
Project files cannot set mode policy, budgets or classifier consent.
Use only project route files you trust.

## Read configured, preferred and actual separately

Open `/router routes` and choose **Edit cell**.

- **Current configuration:** the file-backed or activated session cell.
- **Mapped configured effort:** that cell's effort after capability mapping and any tier-wide override.
- **Current preferred:** the mode-adjusted text route, with its source and model/effort lever.
- **Queued preferred:** the route after queued mode or cell changes activate.
- **Actual:** the physical target and effort delegated to Pi, shown in Now and the route strip. This is not proof of the provider's transmitted or served settings.

The Routes list also shows preferred pairs alongside configured activity cells.
A pin, effort override, disabled activity routing or declared fallback has an explicit preview label.
Unapplied drafts do not replace the current preference.

**Preferred is not a prediction of actual generation.**
The preview assumes text input. It shows rating, billing and cache declarations
before Auto ranking, history checks or holds. It cannot know the next request's
context size or account entitlement.
Generation revalidates input, context and authentication.
Advice, a switch-cost hold or temporary recovery can also change the result.

## Recover from a failing cost route

Cost mode can keep the logical tier `high` while using a cheaper physical model.
For example, OpenAI `high + ops` prefers Terra/medium instead of its balanced Sol/medium pair.
Ordinary one-tier escalation cannot move above high.

The router now restores the **balanced high cell** after the existing failure trigger:

1. A tool fails.
2. A successful Pi `edit` or `write` occurs.
3. The same tool fails again with the same normalized output, in the same user turn.

Recovery requires a validated same-turn native continuation on a cost-transformed high route.
It uses only the current prevalidated matrix. It adds no fallback model or retry.
Recovery arms only when a balanced high plan is eligible. Otherwise, the eligible cost incumbent remains.
The logical mode remains `cost`. The strip marks **↑ cost recovery**; the detailed Now view explains the balanced high route.
Following tool requests can reuse that immutable recovery plan. Fresh eligible reviews can still change activity.

The recovery lasts through the failing turn and the cost mode's configured `escalationHoldTurns` further user turns.
Its branch, configuration and policy scope must still match.
It does not renew indefinitely from the same failure in the same turn.
A new turn can trigger recovery again after another failure/edit/failure sequence.

Pins, explicit effort overrides, budget policy and Google thought-signature constraints retain precedence.
A changed configuration or sibling branch cannot inherit the recovery.
Reload, shutdown and a fresh provider runtime clear the hold. Resuming does not restore it.
Other modes keep their ordinary one-tier failure escalation.
See [failure detection limits](user-guide.md#repeated-tool-failures).

## Tune switching policy

For fresh tool-loop reviews, the Table cost check accepts an estimated switch
cost up to `stay × (1 + 2 × (1 − costSensitivity))` unless relevant strong advice
overrides it. This is a tolerance for catalog estimates, not a spending limit.
At the default balanced sensitivity of 0.5 the tolerance is twice the stay cost.
This check does not reprice new user tasks against an old task. Auto ranks
from accepted demand, not necessarily the result of the Table cost check.

| Mode       | `costSensitivity` | `escalationHoldTurns` |
| ---------- | ----------------: | --------------------: |
| `cost`     |               0.8 |                     1 |
| `balanced` |        configured |            configured |
| `quality`  |               0.2 |                     4 |

These values are untuned starting points.
Policy precedence is global `switchPolicy`, then the user-owned
`profiles.<name>.switchPolicy` partial patch, then the mode patch, then an explicit
Settings edit for the session. Omitted profile fields inherit rather than reset
other policy values. Project files cannot set profile policy.

For example, a personal profile can set `switchPolicy.strongAdviceConfidence` to
`0.8` while a work profile retains `0.9`. This lets sufficiently strong relevant
advice override an estimated switch-cost hold sooner. CDF-selected tiers do not
become confident top-choice evidence. The threshold does not bypass eligibility,
pins, budgets or cancellation.
Override a mode patch in the user file, for example:

```json
{
  "modes": {
    "cost": {
      "policy": {
        "costSensitivity": 0.7,
        "escalationHoldTurns": 0
      }
    }
  }
}
```

This example limits a cost-mode escalation or recovery hold to the failing turn.
It does not disable the failure response.
An effort-only change can increase thinking and output tokens even when the catalog price per token stays unchanged.
See [cache and cost limits](user-guide.md#read-costs-and-cache-data).

### When a proposed move waits

While the same task continues, a fresh proposal can be held on an eligible
current route (the **incumbent**). `switchPolicy.stability` defaults to on
for Auto, off for Table. In Shadow, the Auto comparison uses Auto's default
and generation uses Table's. An explicit boolean applies to both. These checks
are separate from the Table cost check and do not block mandatory recovery.

| Mode | `upgradeVotes` | `downgradeVotes` | `downgradeMass` | `minDwellRequests` |
| --- | ---: | ---: | ---: | ---: |
| `cost` | 2 | 1 | 0.65 | 4 |
| `balanced` | 2 | 2 | 0.90 | 8 |
| `quality` | 1 | 3 | 0.95 | 16 |

Vote thresholds are integers 1–100, mass is 0–1, and dwell is 0–1000
successful requests on the incumbent, **not** reviews or user turns. Each
fresh, validated recommendation for the same move can supply one vote. Reuse
adds none. Votes do not transfer to a competing proposal, new task, changed
policy, branch, session or different actual route. Across user turns, the
classifier must confirm continuation of an anchored goal.

Direction compares capability scores when both are known, otherwise tiers.
A change of cell with identical model and effective effort needs no gate.

- **Upgrade:** wait for votes, not dwell. A confident top-choice recommendation
  above the incumbent can move immediately at `strongAdviceConfidence`, or
  when both the recommendation and target jump at least two tiers. Strong
  relevant advice can override the short cost check even when the incumbent
  already meets demand. Cumulative probability alone cannot trigger this exception.
- **Downgrade:** require fresh accepted activity and phase evidence of progress
  (`verify`, `execute` or `report`), sufficient route probability, votes, dwell
  and a strictly cheaper applicable estimate. Probability is the chosen option's
  mass or the cumulative mass for a cumulative choice, not the confidence score.
  A new notification or stale phase cannot establish progress. Without activity
  and phase questions a same-task downgrade can therefore stay held.
- **Equal capability:** require dwell and a strictly cheaper applicable estimate.

The estimate is normally the horizon. In Auto, fresh accepted `verify` or
`report` evidence uses a one-request-away-and-back estimate by default for
optional moves; explicit `returnRule: off` or `shadow` leaves the horizon gate
in effect. Unknown and break-even comparisons cannot establish payback.

Use **Now → Candidates** to compare target versus selection and **Settings**
for effective thresholds. `votes`, `progress`, `mass`, `dwell` and `payback`
are movement holds, not provider quota errors. See [catalog assumptions](user-guide.md#compare-a-switch-with-staying).

## Verification and limits

The [Terra acceptance record](testing/terra-018-acceptance.md) separates real model-backed runs from local fixtures.
The [policy evidence](research/2026-10-27-terra-defaults.md) explains the derived defaults.
The [0.17 mode acceptance record](testing/routing-modes-017-acceptance.md) describes the earlier policy.
The [earlier offline estimate](research/2026-10-21-routing-modes-impact.md) predates the new activity presets.
It does not validate their savings or answer quality.
