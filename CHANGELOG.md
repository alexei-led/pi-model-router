# Changelog

## [0.30.1] - 2026-12-31

### Summary

Reduce reasoning effort on built-in high-tier routes and keep the selected model when Pi starts or resumes a session.

### Changes

- Balanced high defaults to Sol/medium or Opus/medium; quality prefers high. OpenAI cost uses Terra/xhigh for hard work and keeps Terra/medium for explore, docs and ops.
- Keep SDK-selected non-router models and restore the router for a resumed routed reply (#39). On an existing routed branch, Pi cannot distinguish automatic restoration from an SDK creator explicitly choosing the last reply's physical model; both restore the saved router profile.

### Upgrade

Restart Pi or run `/reload`. No configuration migration is required. The previous OpenAI example ladder gains the new cost and quality preferences without changing its configured balanced Sol/high route.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.30.0...v0.30.1)

## [0.30.0] - 2026-12-30

### Summary

Keep the route below the editor and change common settings without covering the conversation.

### Changes

- In fullscreen Pi, click the route to open Quick or use the strip’s mode, pin and next-turn effort menus. Keyboard controls remain available in both terminal modes.
- Choose a strip above or below the editor, a footer status or no strip. Use inline, side, bottom or automatic panel placement. Below 100 columns the panels stay inline and Quick omits the charts.
- Open `/router settings` to preview the layout and save it for the session branch. Quick and the inspector show the installed version when space permits.

### Upgrade

Restart Pi or run `/reload`. No file migration is required. New defaults are `ui.placement: "below"` and `ui.panel: "inline"`. To keep the previous placement, use `"above"` and `"side"`. Sessions that switched to footer status keep that preference.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.29.0...v0.30.0)

## [0.29.0] - 2026-12-29

### Summary

Open a compact Quick panel for everyday routing controls in Pi.

### Changes

- Run `/router` to see the actual route, queued changes, context size, catalog generation cost and recent observed model switches.
- Use **P** for profile, **M** for mode, **I** for pin and **E** for one-shot effort. Mode and pin apply at the next user turn. **U** opens Usage; **D** opens detailed routing observations.
- The default strip uses one line. `/router widget` still switches to a compact footer status. Text status is shorter and command help groups common controls.

### Upgrade

Restart Pi or run `/reload`. No configuration migration is required. If you used bare `/router` to open the detailed inspector, use `/router details` instead. The Routes, Classifier, Usage and Settings commands still open their detailed views and retain session editing where applicable.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.28.1...v0.29.0)

## [0.28.1] - 2026-12-29

### Summary

Protect classifier input and reduce avoidable cache rebuilds.

### Changes

- Keep native local shell commands, their output, and Router command readouts out of classifier requests. Mask common curl and kubeconfig credential formats before clipping. Generation input is unchanged.
- Keep an eligible warm route when an unmarked intercom message proposes a costly switch without strong advice. The message can still start a new task. Explicit steering and notification intent keep their existing behavior.
- Use the one-hour Anthropic tariff in catalog estimates when Pi requests supported one-hour cache writes. Measured usage already uses Pi's reported token buckets.
- Show a catalog input estimate when a manual model pick would materially raise the price of the current context. The notice does not block the switch.

### Upgrade

Restart Pi or run `/reload` after updating. No configuration migration is required.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.28.0...v0.28.1)

## [0.28.0] - 2026-12-26

### Summary

Hold models when their subscription quota runs out, and stop raising Claude and GPT to `max` automatically in quality mode.

### Changes

- Recognize Codex usage-limit errors and Claude extra-usage exhaustion as quota holds. Use the reported Codex reset when available. Skip held models and try the configured fallbacks. If none can run, fail without another provider call. See [quota holds](docs/user-guide.md#share-a-quota-hold-across-models).
- Quality mode no longer steps up to `max` except for DeepSeek, GLM, Kimi and MiniMax. Explicit effort choices still apply.
- When no route is eligible, report missing models and unsupported inputs or effort levels. Identify the profile when warning about unknown profile keys.

### Upgrade

Restart Pi or run `/reload` after updating. No configuration migration is required.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.27.1...v0.28.0)

## [0.27.1] - 2026-12-22

### Summary

Refresh the built-in model choices for OpenAI and Anthropic activity routing.

### Changes

- OpenAI medium debugging uses Terra 6.1 in balanced and cost modes. Balanced high coding uses Astra 6.3 when eligible; generic high and the cost-mode high coding preference remain on Sol.
- Anthropic presets use Sonnet and Opus 5.6, retain Haiku 5.5, and prefer Sonnet for medium debugging and planning. Older Sonnet and Opus 5.5 profiles remain recognized.
- The bundled examples use Jev 1.16 and prefer Sonnet 5.6 for medium coding.

### Upgrade

Restart Pi or run `/reload` after updating. Check the provider's catalog before adopting the new example model IDs. Explicit model declarations in existing profiles are not rewritten.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.27.0...v0.27.1)

## [0.27.0] - 2026-12-20

### Summary

Auto can fit a lighter effort and consider the cost of returning after a short step. Table remains the default.

### Changes

- Auto prefers an adequate effort on the same physical model for ordinary upgrades when an eligible cell exists. Strong advice can skip the step. Shadow compares Table with this Auto without another model call.
- For accepted verify/report phases, Auto can use a one-request-away-and-back catalog scenario when evaluating optional moves. The estimate is not a prediction of task length, cache hits or savings.
- Run `/router report` for a shareable retained-branch summary without model names, prompts or provider errors. Candidates shows rating provenance and recent comparable generation timings. History collection is opt-in; costs are estimates, not a bill.
- A failed configuration reload now keeps the last valid configuration and queued effort while cancelling pending advice. A valid continuation can retain its in-use effort across an unchanged reload.
- Pin and thinking commands no longer confirm success if the session state cannot be saved. Holds, eligible fallbacks and cancellation safeguards remain in effect.
- Advertise live fallback capabilities to Pi when a primary is unavailable, so Pi can compact against the available context window. Router still protects smaller physical windows when auto-compaction is off.

### Upgrade

Update the extension and restart Pi or run `/reload`. No configuration migration is required. Existing Auto selections use the new policy immediately; select `/router engine table` to use the deterministic table. Existing version 1 replay files remain readable; new captures require the 0.27 replay reader. See [Auto ranking](docs/user-guide.md#how-auto-ranks-routes) and [switch estimates](docs/user-guide.md#compare-a-switch-with-staying).

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.26.0...v0.27.0)

## [0.26.0] - 2026-12-16

### Summary

Compare routing policies without an extra model call. Table remains the default. Shadow runs Table and shows what Auto would select. Auto ranks eligible routes using your capability ratings, billing declarations and Pi's catalog prices.

### Changes

- Switch engines with `/router engine table|shadow|auto|default`. Inspect candidates, movement decisions and active holds in `/router`. Queue a one-turn adjustment with `/router effort up|down|cancel`.
- Configure cache behavior per model. Inspect estimated rebuild cost, payback and the cost of returning to a model. These estimates are not bills or guaranteed savings.
- Review classifier reliability, route reversals and cache writes. With debug logging enabled, export a bounded decision trace for offline comparison. Trace metadata can be sensitive.
- Mask common credential patterns in classifier text and pause advice after repeated transient failures. Masking cannot remove all private information.
- Distinguish provider-reported model mismatches from router fallbacks. Protect models that require their own history and restore branch controls and costs on tree navigation.

### Upgrade

Update the extension and restart Pi or run `/reload`. No configuration migration is required. Before enabling Auto, review the [setup and rollback guide](docs/user-guide.md#try-shadow-then-auto). A profile named `auto` does not activate the engine. Use direct model references when [physical restrictions exclude virtual targets](docs/user-guide.md#nested-virtual-models). Switching providers can send conversation history to another service. Classifier approval is still explicit.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.25.0...v0.26.0)

## [0.25.0] - 2026-11-19

Add six explicit first-word controls for one turn’s model tier or reasoning effort.

### Changes

- `morethink` and `lessthink` step one supported effort level. `highthink` and `lowthink` step one eligible tier. `maxthink` and `nothink` pick the highest and lowest eligible tier. See [prompt controls](docs/user-guide.md#adjust-one-turn-with-a-prompt-keyword).
- Controls keep the selected activity and active routing mode, apply through validated tool continuations, and do not carry to the next user turn. Pins, soft budgets, session effort overrides and continuation safeguards still apply. Configured fallbacks and quota holds are unchanged.

### Upgrade

Update the extension and restart Pi or run `/reload`. No configuration migration is required.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.24.0...v0.25.0)

## [0.24.0] - 2026-11-19

Configured fallback chains skip models that are cooling down or have exhausted a known quota.

### Changes

- Temporary provider failures hold only the affected model. Recognized shared quota failures hold models with the same user-configured `quotaGroup`. The router uses provider timing when available and does not guess a reset date.
- The selected route keeps its configured fallback order. The router can switch before output, but does not replay a partial response. Known authentication, permission and invalid-request failures stop instead of switching providers.
- The [user guide](docs/user-guide.md#configure-fallbacks) shows cross-provider fallback and quota-group configuration. Holds do not persist across reloads.

### Upgrade

Update the extension and restart Pi or run `/reload`. No configuration migration is required. Add `quotaGroup` to model aliases only if they share the same account quota.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.23.1...v0.24.0)

## [0.23.1] - 2026-11-18

Keep weak classifier advice from causing unsupported tier switches.

### Fixed

- A low-confidence cumulative proposal no longer raises the tier above both the classifier's top choice and the starting tier. The starting tier is the configured eligible baseline on a new request and the running tier during a review.
- Classifier abstention during a tool-loop review counts toward the running tier, not the new-task baseline. Fresh advice that supports a lower tier can still downshift under the existing switch-cost policy.

### Changes

- Lower the default cumulative `advisor.probabilityThreshold` to `0.60`. Explicit global and per-profile thresholds still apply.

### Upgrade

Update the extension and restart Pi or run `/reload`. No configuration migration is required.

### Development security

- Full `npm audit` reports a Picomatch ReDoS advisory in the development toolchain; no patched stable Picomatch is available. The published router has no direct runtime dependencies, and a clean production install did not include Picomatch. Pi and its own dependencies must be audited separately.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.23.0...v0.23.1)

## [0.23.0] - 2026-11-18

Let a profile use its routing table without automatic effort changes.

### Changes

- Set `"effortPolicy": "table"` in a user profile to use eligible mode rows or the base row, without legacy effort steps or cross-tier mode substitutions. Unsupported effort rounds down; a model with no supported level at or below the request is ineligible. Profiles without the setting retain their mode and effort mapping rules.

### Fixed

- Revalidate the exact model and effort selected for each generation attempt. A capability change between planning and dispatch no longer substitutes a different effort. With table policy, each declared mode fallback maps the configured effort independently of the primary model.

- Use the selected route or fallback's declared context window when its registered model does not report one. Mode selection and generation no longer use conflicting limits.

### Upgrade

Update the extension and restart Pi or run `/reload`. Enable table policy on the profiles that need it. If a session already has an effort override, run `/router thinking auto` to use the table again.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.22.2...v0.23.0)

## [0.22.2] - 2026-11-18

Stop a model switch from setting a router effort override.

### Fixed

- Switching from a router profile to another model, or to another router profile, no longer saves the new model's thinking level as an all-tier effort override for the previous profile. Pi emits that thinking change before `model_select`, so switching to a model whose thinking level was `max` left every tier of the router profile at `max` and bypassed mode preferences after you switched back.

### Upgrade

Update the extension and restart Pi or run `/reload`. A session that already saved an unwanted override keeps it until you run `/router thinking auto`. No configuration migration is required.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.22.1...v0.22.2)

## [0.22.1] - 2026-11-18

Preserve routing priority when a running tool loop is reviewed or changes mode.

### Fixed

- Raise the repeated-failure escalation floor from the route that issued the failing tool call, even if a background review recommends a lower tier.
- Keep the prior activity and tier when they remain eligible after a mode change, even if the new baseline uses the same model.

### Upgrade

Update the extension and restart Pi or run `/reload`. No configuration migration is required.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.22.0...v0.22.1)

## [0.22.0] - 2026-11-18

Use GPT-6.2 Sol for built-in OpenAI routes that previously selected GPT-6.1 Sol.

### Changes

- Update the OpenAI activity presets, mode preferences, and example ladder. GPT-6.1 Terra and GPT-6 Luna keep their lower-cost roles. Existing Sol 6 and 6.1 profiles remain recognized, and user-defined generic routes are not rewritten.
- Refresh the development toolchain and pinned GitHub Actions. Pi and Node runtime minimums are unchanged. The development-only Picomatch advisory remains open.
- Add focused `test:unit` and `test:host` commands, reduce repeated Pi startup in host tests, and cover cancellation and visible-output errors on fallback routes. The full test and coverage commands still run both suites.

### Upgrade

Confirm your Pi provider registers `gpt-6.2-sol` before adopting the new example ladder. Update the extension and restart Pi or run `/reload`. No configuration migration is required.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.21.2...v0.22.0)

## [0.21.2] - 2026-11-17

Preserve the current routing task when an incremental subagent completion arrives.

### Fixed

- Treat `subagent-incremental-child-notify` as a progress notification, including when it wakes an idle parent. Explicit steering still starts a new task; notification text remains available to generation.
- Explain why a classifier's top tier can differ from the selected cumulative-probability tier.

### Changes

- Update development tooling to Vitest/coverage 5.1.0 and Knip 6.45.1, allowing patch updates with `~` version ranges. Refresh the locked Vite dependency to 8.3.8. These updates do not resolve the development-only Picomatch advisory; no patched stable version is available.

### Upgrade

Update the extension and restart Pi or run `/reload`. No configuration migration is required. Reload router configuration separately with `/router reload` if it changed in a running session.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.21.1...v0.21.2)

## [0.21.1] - 2026-11-16

Choose explicit cost and quality model/effort targets for mixed-provider tier and activity routes.

### Changes

- Add `modeRoutes.cost` and `modeRoutes.quality`; the cell itself remains the balanced route. Explicit cost targets can favor another provider without requiring a cheaper catalog input price.
- Merge partial mode targets across project and activity overrides, inherit generic targets in sparse activities, and allow `null` to remove an inherited target.
- Include mode-only model capabilities in the logical router model. Preserve eligibility checks, pins, effort overrides and each selected target's fallback list.

### Upgrade

Update to 0.21.1 before adding `modeRoutes`, then restart Pi or run `/reload`. Older versions ignore these targets. Existing configurations retain their mode behavior.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.21.0...v0.21.1)

## [0.21.0] - 2026-11-15

Align default-owned OpenAI routes with reasoning and implementation roles, and keep adaptive ops work off unvalidated generic downgrades.

### Changes

- Prefer Terra/high for medium code, Sol/medium for medium debug/plan/review, and Terra/medium for ordinary workers in balanced and cost modes. Cost high reasoning/code and matching generic ladders prefer Sol/high; bounded explore/docs/ops may retain Terra/medium. Quality remains model-first. Existing micro cells and user-owned generic/custom routes are unchanged.
- Keep durable ops goals while accepted reasoning/production phases use same-tier debug/code preferences. Weak/report phases retain eligible continuations or use the fresh-request baseline. Explicit cells and use-tier resets remain authoritative; unknown inherited generic suitability cannot silently weaken an ops specialization. Accepted engineering intent survives protected physical-plan reuse and later failure escalation, even after refused review diagnostics.
- Prefer exact Haiku 5.5/high for automatic quality instead of blanket xhigh promotion; medium bounded ops keeps its xhigh exception. Pins and manual effort choices remain valid.
- Record delegated effort separately from SDK-message effort, and label Pi usage estimates and missing cost coverage. Neither SDK settings nor catalog estimates establish transmitted/served settings, bills, quotas or task acceptance.
- Refresh hermetic current-runtime tariff fixtures and generated route tables without changing SDK requirements, advisor budget exclusions, fallbacks or native session fences.

### Upgrade

Update the extension and restart Pi or run `/reload`. No schema migration is required. Existing custom generic ladders keep their mode transform; use the example Luna/off, Luna/high, Terra/medium, Sol/high ladder to opt generic OpenAI cells into model-aware defaults.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.20.1...v0.21.0)

## [0.20.1] - 2026-11-13

Keep a task's durable goal distinct from its current work phase when activity routing is enabled.

### Changes

- Ask the approved Pi classifier for goal and phase independently. A confident, bounded verification or execution phase can select ops; editing, reasoning and reporting retain the task goal.
- Keep a bounded runtime-only goal anchor across user turns only when the classifier confirms continuity. New tasks replace it; ambiguous continuity falls back conservatively. Native owner, branch, message-prefix and request-epoch fences prevent stale reuse.
- Show goal, phase and effective route activity separately; keep historical activity counts separate. Missing, invalid or stale phase retains the goal route. Missing continuity never seeds an anchor; ambiguous anchored follow-ups use the eligible baseline.

### Upgrade

Update the extension and restart Pi or run `/reload`. No configuration migration is required. Diagnostic text changes from `activity` to `goal` for new goal/phase decisions.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.20.0...v0.20.1)

## [0.20.0] - 2026-11-11

Make the router inspector easier to scan without changing routing policy.

### Changes

- Keep the Routes grid and generic routes visible; move long activity-override and fallback listings behind **Details**. Now, Routes and Usage keep independent detail states.
- Shorten Now, Classifier and Settings text. Keep actual generation, proposals and queued edits separate; keep approval and credentials in user configuration.
- Let **1–5** switch tabs while selectors or actions have focus. Digits still edit focused budget and deadline inputs; route pickers retain their own input handling.
- Show missing current generation observations without claiming the profile has never generated.
- Fix classifier readiness when drafting **None**: it no longer substitutes the active classifier for the cleared selection.
- Refresh locked development Pi packages to 1.5.2, removing the minimatch advisory from this repository's dependency graph. This does not update a separately installed Pi host. Docs now distinguish the tested Pi SDK 1.5.2 from the supported minimum 1.1.0.

### Upgrade

Update the extension and restart Pi or run `/reload`. No configuration migration is needed; the router still supports Pi 1.1 or newer. `/router reload` reloads configuration, not extension code.

Mouse support and a persistent sidebar are not part of this release. The inspector keeps its keyboard-driven compact overlay on wide terminals and inline view on narrow terminals.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.19.0...v0.20.0)

## [0.19.0] - 2026-11-04

Show the route the same way on every surface, and show one set of catalog costs.

### Changes

- Name tiers with bars on every surface: `▂` micro, `▂▄` low, `▂▄▆` medium, `▂▄▆█` high. Lists run micro to high everywhere.
- Redraw the widget as two short lines: bars, model name, effort, activity noun and a reason in a glyph and at most three words (`↑ stronger`, `↓ cheaper`, `= fits`, `… waiting`, `! timed out`, `⏵ pinned`). The second line holds profile, mode and classifier time. The widget no longer shows cost; Pi's footer already does.
- Keep the footer status (widget off) to one short line: bars, model, effort and one marker, `⏵` for a pending change or `!` for a recovered problem. It no longer fills the whole terminal width, which other extensions share.
- Write one `Model changed: A → B · reason` line when the router moves to another model between turns. An effort-only change does not write it.
- Draw `/router status` and `/router log` as transcript entries kept in the session and out of model context. One-line confirmations stay notices. Print and JSON modes are unchanged.
- Put money first in the Usage tab: the catalog cost, one row per tier, and an estimate of the same tokens on the model you selected before the router. The estimate is missing without a positive price for that model.
- Use one format for money (`$1.24`, `<$0.01`, `unknown`), differences (`−$1.86 (−60%)`), time (`412 ms`, `1.2 s`) and percents (`13%`). Label every figure `catalog`. Diagnostic lines keep four decimals.
- Say `classifier` for the advice service in every label. Configuration keys stay `advisor.*`.
- Generate the help text and the completions from one command table. Share the thinking messages between the command and the Pi thinking-level handler.
- Offer `max` in the inspector's effort selector, as `/router thinking` already accepts it.
- Remove unused `formatAdvisorFooter`, the `🧠` and `🧭` emoji, `Pi classifier`, and the `future cache warmth=unknown` log text.

### Upgrade

Update the extension and run `/reload`. No configuration change is needed. Pi 1.1 or newer is required, as before.

Text output changed. A script that parses `/router status`, `/router log` or the strip must read the new lines: the status title is now `Router on` or `Router off`, the log uses `→` and integer percents, and the widget no longer prints tier words, `last`, or `recorded $…`. No action is needed if you only read the screen.

The router holds no prices. Pi's catalog lists Sonnet 5.5 cache reads at $0.20 per million tokens where Anthropic's page lists $0.10, and DeepSeek at its peak price. Costs for those models read high until Pi's catalog changes.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.18.2...v0.19.0)

## [0.18.2] - 2026-10-28

Tune classifier confidence, switching and notification handling per user profile without changing other profiles.

### Changes

- Allow profile advisor confidence/probability overrides while preserving exact classifier consent, shared-call cancellation and policy fences.
- Add partial profile switch policy below mode/session patches. Omitted fields inherit global policy.
- Add exact profile `notificationTypes`, such as `intercom_message`, to preserve the routing goal across peer updates. Native provenance is required; explicit steering wins. No prompt-text regex is used and generation retains every message.
- Keep these controls user-owned. Project files cannot override them. Defaults, baseline tiers and generation routes are unchanged.

### Upgrade

Update the extension and run `/reload` before adding profile advisor tuning. Older versions reject the new advisor fields. See [classifier configuration](docs/classifier-advisor.md#advisor-configuration-reference).

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.18.1...v0.18.2)

## [0.18.1] - 2026-10-27

Preserve the routing goal across identified extension notifications without changing user-owned routes or classifier thresholds.

### Fixes

- Keep explicitly marked notifications and `subagent-notify` completion notices as bounded progress evidence instead of new task anchors. Preserve valid tool continuation, review cadence, full-request context eligibility and the active goal/tool chain during truncation.
- Keep unknown custom/intercom messages as steering. Extensions can explicitly mark notification or steering intent through custom-message details; ambiguous native provenance retains steering behavior.

### Upgrade

Restart Pi or run `/reload` after updating. No router configuration migration is required; baseline tiers, activity defaults and the default tool-result policy are unchanged. See [notification recognition](docs/classifier-advisor.md#goals-steering-and-notifications).

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.18.0...v0.18.1)

## [0.18.0] - 2026-10-27

### Summary

Use Terra-aware, model-first OpenAI mode defaults while preserving explicit routes and exact provider identities.

### Changes

- Recognize `gpt-6.1-terra`. Built-in OpenAI activities use Terra at balanced/medium and cost/high, Luna at cost/medium, and Sol at quality/medium. Code/debug prefer Terra/xhigh; other Terra activities prefer medium. Low quality prefers Terra/medium; high quality prefers Sol/xhigh.
- Apply exact mode alternatives before advice through the same immutable route matrix used by generation and current/queued previews. Normalize each target's own alias metadata against Pi's live provider-scoped catalog.
- Keep generic user declarations unchanged. Automatic generic alternatives require the exact new example ladder; explicit activity/session cells keep their own inheritance and legacy transforms. Anthropic, mixed and arbitrary profiles do not acquire OpenAI targets.
- Preserve declared-only pre-visible generation fallbacks, effort mapping, input/context eligibility, soft-budget advisor exclusion, cancellation and native owner/configuration fences. Cost/high repeated-failure recovery still restores bounded balanced Sol high cells.
- Include mode-target metadata in queued-cell revision checks and distinguish a mode model preference from another tier's lever.

### Upgrade

1. Before upgrading, set `profiles.<name>.activityPreset: "off"` to disable all automatic activity/mode defaults and retain legacy tier-mode behavior. Otherwise recognized existing profiles receive new physical models on reload and spending can change. `activityRouting: "off"` excludes activities only.
2. Restart Pi or run `/reload` after updating. `/router reload` reloads configuration, not extension code.
3. Inspect Routes and the exact provider's live catalog. Defaults do not grant classifier consent, credentials or permissions.

See [mode ownership and precedence](docs/routing-modes.md#openai-default-preferences), [policy evidence](docs/research/2026-10-27-terra-defaults.md), and [verification and limits](docs/testing/terra-018-acceptance.md).

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.17.0...v0.18.0)

## [0.17.0] - 2026-10-25

### Summary

Recognized OpenAI and Claude profiles receive built-in activity routes. Settings now selects modes and previews preferred routes.

### Changes

- Add seven-activity, four-tier defaults. Exact family recognition preserves provider IDs. Unknown or mixed profiles retain explicit routes.
- Explicit sparse cells retain generic inheritance. `null` restores the base route. User-level `activityPreset: "off"` disables defaults.
- Mark built-ins `B`, rename strip `generic` to `base`, and distinguish configured, current/queued preferred and actual routes.
- Add a session mode selector beside Pin. Apply queues the next user message, including consumed steering/follow-ups. `/router mode` still changes the next request. Activated modes survive resume, not `/new`.
- Recover a validated cost-transformed high tool route after the same failure repeats with a successful edit/write between. Temporarily restore its balanced high cell without changing the logical mode. Keep pins, manual effort, budgets, native branch/configuration fences and Google continuation constraints.
- Avoid switching to an unrelated activity merely to reuse a model after a mode change.
- Add generated preset/mode tables, executable tuning examples and native acceptance records. Defaults remain derived policy, not measured quality equivalence or savings.

### Upgrade

1. Before upgrading, set `profiles.<name>.activityPreset` to `"off"` to opt out of the new defaults. Otherwise recognized profiles activate defaults, which can introduce models and increase spending.
2. Restart Pi or run `/reload` after updating the package. `/router reload` reloads configuration, not extension code.
3. Check `/router status`, Routes and classifier readiness. Defaults do not grant classifier consent or account access.

See [activity tuning](docs/activity-routing.md), [routing modes](docs/routing-modes.md) and [release readiness](docs/testing/release-017-readiness.md), including the separate Pi-host dependency advisory.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.16.0...v0.17.0)

## [0.16.0] - 2026-10-21

### Summary

Choose a routing mode, `cost`, `balanced` or `quality`, per profile, project or session. Repeated tool failures now escalate one tier, and project router files can no longer change user policy.

### Security

- `.pi/model-router.json` can now set only routes, `activityRouting`, `ui` and `mode`. Before 0.16.0, a cloned repository's file could set model aliases (including `effortCacheSharing`), `switchPolicy`, `maxSessionBudget`, `debug` and other keys. Those keys are now ignored with a warning that shows no values. Advisor settings remain user-only. Project routes can still name any registered model and set route capabilities, so open project files only from repositories you trust.

### Changes

- Add routing modes. `cost` uses the next lower tier's model when it is cheaper and holds the request, otherwise one effort level lower, but not below `low`. `quality` uses one effort level higher, otherwise the next tier, and never moves to `high` over the budget. `balanced` (default) keeps the configured routes. `micro`, pins and effort overrides are not changed.
- Set the mode with `profiles.<name>.mode`, a top-level `mode` in the project file, or `/router mode cost|balanced|quality|default` for the session. The session override survives resume, not `/new`. A change applies from the next request, and advice made for another mode is not used.
- Each mode adjusts `costSensitivity` and the escalation hold. `modes.<mode>.policy` replaces these values, and a Settings-tab edit overrides them for the session. The values are untuned starting points.
- Escalate one tier when the same tool fails twice with an `edit` or `write` between, in one user turn. The escalation lasts `switchPolicy.escalationHoldTurns` more user turns (default 2; `cost` 1, `quality` 4).
- Show the mode, its source and the lever in the route strip, `/router status`, the inspector and `/router log`.
- Disable a `low`, `medium` or `high` tier that sets `off` or `minimal` effort, with a warning, unless its model is declared `reasoning: false`.
- Add a generated [routing decision matrix](docs/decision-matrix.md) and an [offline cost estimate](docs/research/2026-10-21-routing-modes-impact.md) per mode.

### Upgrade

1. Before upgrading, move any `models`, `switchPolicy`, `modes`, `maxSessionBudget` or `debug` settings from `.pi/model-router.json` to the user file. Otherwise 0.16.0 ignores them.
2. Change `off` or `minimal` effort at `low`, `medium` or `high` to `low` or higher. Otherwise that tier is disabled.
3. Restart Pi after upgrading. Configuration without `mode` routes as before (`balanced`), except that repeated tool failures now escalate. To limit escalation to the rest of the failing turn, set `escalationHoldTurns` to `0` in `switchPolicy` and in `modes.cost.policy` and `modes.quality.policy`.

See [upgrade details](docs/user-guide.md#from-015x-to-0160).

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.15.1...v0.16.0)

## [0.15.1] - 2026-10-21

Fix Pi startup when the optional classifier-catalog extension is installed.

### Fixes

- Load built-in providers through Pi's supported `providers/all` export and reuse the native TypeSafe classifier for Ollama. Direct provider/API imports failed in Pi 1.3.0's bundled extension loader.
- Explain when the catalog extension is needed, its global startup behavior, and how to update a chezmoi-managed copy. Add an isolated Pi startup regression check.

### Upgrade

Replace separately installed classifier-catalog copies with `docs/examples/classifier-catalog.ts` from this release, then restart Pi. For chezmoi-managed copies, update the source and apply that target first. Updating the router npm package alone leaves those copies unchanged. The router still supports Pi 1.1+; the optional catalog example requires Pi 1.3+.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.15.0...v0.15.1)

## [0.15.0] - 2026-10-21

### Summary

Expose model changes and classifier readiness in five inspector tabs.

### Changes

- Add Now, Routes, Classifier, Usage and Settings tabs, with direct `/router routes` and `/router classifier` commands, narrow-layout navigation and preserved drafts on resize.
- Separate retained model switches from effort-only changes, excluding reviews and unknown history gaps.
- Promote the activity/tier route grid and existing searchable editor. Preserve inherited metadata on unchanged selections, ordered fallbacks and next-user-turn activation.
- Explain classifier enablement, exact selection, profile approval and text-input compatibility. Keep last-operation diagnostics visible with logging off and refresh them before generation finishes.
- Fix classifier catalog cycling, add an explicit session None selection, and keep credentials and consent read-only.
- Lead Usage with retained counts, switch counts and known-cost coverage. Put technical counters behind Details and make logging-off state explicit.
- Document pinned Jev 1.14, Clef variants, OpenAI Decisions and local classifiers. Add an optional Pi 1.3+ catalog example. Update the locked Vite test toolchain to its patched release.

### Upgrade

Restart Pi after updating to load the new inspector and commands. Routing policy, pins and classifier approvals are unchanged. The reference configuration selects pinned Jev 1.14 but keeps advice disabled; register and approve a classifier before enabling it. The optional catalog example needs Pi 1.3+, while the router still supports Pi 1.1+.

### Verification

Release gates and native isolated Pi/agterm fixtures validate automatic route changes, draft/queued controls, route activation, classifier approval and timeout diagnostics, logging-off state, themes and resize. Fixtures use no network or personal credentials. See [acceptance and limits](docs/testing/router-observability-015-acceptance.md).

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.14.0...v0.15.0)

## [0.14.0] - 2026-10-12

### Summary

Adapt physical model and reasoning effort during long tool loops, use switch-cost estimates in routing decisions, and edit activity routes through Pi's native inspector.

### Changes

- Review bounded current-loop progress in the background. Fresh recommendations can raise or lower tier, activity and effort on the next request without delaying current generation. Keep the logical `router/<profile>` selection stable.
- Compare staying with switching over a short request horizon, including estimated context/cache rebuild cost. Hold an uneconomic proposal unless validated strong advice overrides it. Same-model effort changes respect declared cache sharing; estimates are catalog scenarios, not billing or cache guarantees.
- Add a searchable physical-model and supported-effort Routes editor with sparse cell overrides, reset/inheritance, queued activation and capability refresh. Keep tier-wide effort overrides authoritative and explain masked cell effort.
- Distinguish actual, proposed, held, initial/review and pending decisions in the Signal Panel. Preserve native wide/narrow layouts and themed row backgrounds.
- Fence reviews to the current session, turn, branch and policy. Expire advice after its next-request window. Preserve pins, generation budgets, cancellation and immutable explicit fallbacks. Leaving the router does not interrupt an active response.

### Upgrade

Restart Pi after updating. No configuration migration is required. For an enabled, approved classifier, background reviews default to every four requests. Selected recent text can contain private data and reviews add advisor requests. Set `advisor.reviewEveryRequests: 0` for task-boundary-only advice; initial advice remains enabled. Existing classifier enablement and exact per-profile approvals still apply.

### Verification

612 tests and release gates pass. Native Pi/agterm fixtures demonstrated upgrades, downgrades and route-edit activation/reset/masking. Cost-held paths have automated coverage; live routing quality, backend cache retention and billing savings were not measured. Post-repaint-fix screenshot capture was blocked by a locked GUI; the regression and bounded Opus review passed. See [acceptance and limits](docs/testing/adaptive-router-acceptance.md).

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.13.0...v0.14.0)

## [0.13.0] - 2026-10-11

### Summary

Add configuration-driven activity-specific model and effort routes while keeping `router/<profile>` stable. Default activity routing is on, but profiles without effective activity overrides keep the existing route-only behavior.

### Changes

- Add sparse `code`, `debug`, `explore`, `plan`, `review`, `ops`, and `docs` route overrides with a single consent-gated classifier operation. Activity routing accepts only `on` and `off`; activity advice never grants classifier consent.
- Carry each selected route cell's validated ordered fallbacks through generation and tool continuations. Keep pins generic-only and apply budget policy before the generic-first baseline.
- Show configured activity cells, generic routes, fallback order, and text-eligibility status in the read-only Settings inspector. Add an actual Pi/agterm screenshot using local fixture models.
- Bind router state and request lifetimes to native Pi sessions. Add real SDK isolation, replacement, steering, continuation, classifier, generation, and UI tests.

### Upgrade

No configuration migration is required. Activity routing defaults to `on`; without effective activity overrides it adds no classifier question or route change. Existing advisor enablement and exact per-profile approval remain required. Native `pi-subagents` automatic routing is not supported; see the [child integration boundary](docs/architecture.md#native-child-integration-boundary).

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.12.1...v0.13.0)

## [0.12.1] - 2026-10-08

### Fixed

- Refresh retained UI history after `/router log clear`, and publish the final off state after a reload removes the active profile.
- Revalidate classifier advice against the current context-window fit. Report terminal generation errors after visible output as failures without retrying or replacing the error.

### Changed

- Split provider request, turn-cache, generation, and runtime responsibilities while preserving Pi-owned authentication and transport, routing policy, cancellation, continuations, and fallback behavior.
- Add regression coverage and CI gates for V8 coverage, unused production code, import boundaries, and complexity.

[Full changelog](https://github.com/alexei-led/pi-model-router/compare/v0.12.0...v0.12.1)

## [0.12.0] - 2026-10-08

Require Pi 1.1.0 and route through any Pi-registered classifier.

### Changes

- Replace provider-specific Jev/Clef transports and the chat-classifier fallback with one typed `modelRegistry.classify()` path. Any registered text classifier can be selected by canonical `provider/model` reference. Pi owns classifier API conversion and authentication.
- Require explicit user enablement and exact per-profile model approvals. Project configuration cannot choose classifiers or grant approval. Route only bounded text; never attach transcript images.
- Use Pi model pricing tiers for hypothetical cache-cost comparisons, and add long-context pricing regression coverage.
- Update the lockfile and peer dependency range to Pi 1.1.0.

### Upgrade

Replace `jev`, `cloudflare`, `classifierModel`, and string advisor settings with `advisor: { enabled, model, ... }` in user config and `profiles.<name>.advisor.models` containing exact canonical classifier references. Configure provider credentials and models in Pi. See [classifier setup](docs/classifier-advisor.md).

## [0.11.0] - 2026-10-06

Unify routing controls under `/router` and add the advisor-neutral Signal Panel.

### Changes

- Open Now, Usage and Settings from one command family. Settings starts with pin; Advanced contains advisor, budget and effort controls. Keep deferred apply/discard/undo and read-only privacy approval.
- Show actual model/effort and readable routing reasons in two lines. Hiding the widget uses one compact footer status instead, without replacing Pi's footer.
- Add recorded-cost budget and retained-tier bars with explicit unknown/partial-cost labels. New sessions enable the strip; restored sessions keep their preference.
- Show Jev, Clef, Clef Flash and the optional Pi classifier by their observed names. Routing policy, authentication and consent are unchanged.
- Keep profile names addressable even when they match a command. Add short status output for print, JSON and RPC without inference.

### Upgrade

1. After upgrading, restart Pi. Replace `/router-ui` with `/router`, `/router-ui usage` with `/router usage`, and Routing/Classifier shortcuts with `/router settings`. The removed command no longer opens an inspector.
2. Replace `/router <profile>` with `/router profile <name>`. Old shorthand gives a migration hint instead of switching.
3. Use `/router status` for short text. Detailed status stays within two widget lines; cache and probability diagnostics remain in `/router log`.

See [migration](docs/user-guide.md#from-010x-to-0110) and
[actual Pi/agterm validation](docs/testing/signal-panel-acceptance.md).

## [0.10.0] - 2026-10-06

Add a native router inspector, Cloudflare advisors, and Pi-managed Jev authentication.

### Changes

- Add `/router-ui [now|routing|classifier|usage]`, a compact above-editor strip, keyboard navigation, responsive layouts and text-mode output. Session drafts support apply, discard and undo; pending settings do not replace the actual route or interrupt tool continuations.
- Show retained-history usage, request deduplication and unknown-cost coverage. This is not lifetime accounting or invoice data.
- Add opt-in Clef and Clef Flash through Cloudflare Workers AI. Provider selection and per-profile privacy approval remain separate; project configuration cannot authorize external advice.
- Route Jev through Pi's classifier registry. Keep explicit Jev model pins, the structured rubric, strict response validation, bounded retries/deadlines and cancellation. Credentials and provider URLs no longer belong in router config.

### Upgrade

1. Keep Pi on 1.0.2 or later in the 1.x series. Before upgrading, run `/login typesafe` or provide `TYPESAFE_API_KEY` to Pi. The generic login menu requires **Sign in with an API key**.
2. Upgrade the router and start a new Pi session. Then remove `jev.apiKey` and `jev.endpoint` from user `model-router.json`. Legacy fields are ignored with a warning; without Pi authentication, Jev advice falls back to baseline. A custom legacy endpoint disables Jev until its URL is migrated into Pi's provider configuration and the old field is removed.
3. Keep your model pin, tuning and profile consent. Nothing transfers credentials or enables a work profile automatically. For Cloudflare, use `/login cloudflare-workers-ai` and its separate user/profile opt-in.

See the [Jev migration guide](docs/jev-advisor.md#migrate-the-old-router-fields)
and [Cloudflare setup](docs/cloudflare-advisor.md).

### Verification

- Update the development lockfile to `source-map-js` 1.2.2 to remove GHSA-68fv-2mgg-jv7q; dependency audit is clean.
- 797 tests; TypeScript/Biome and package checks.
- Actual Pi/agterm UI validation and scoped screenshots.
- Bounded live generation/tool-continuation, Jev, Clef and Clef Flash smoke tests. These are compatibility samples, not quality or latency benchmarks.

## [0.9.2] - 2026-10-04

### Changed

- Validate against Pi 1.0.2 and bound SDK, AI, agent-core, and TUI peer/development ranges to `^1.0.2`. Add an isolated RPC startup test for the router provider without model dispatch, and narrow the provider test to chat models under Pi's mixed-operation model types.
- Keep the custom provider, routing policy, cancellation, continuation, and compatibility dispatch unchanged. Virtual-model migration is not part of this release.

### Upgrade

- Upgrade Pi to 1.0.2 or later in the 1.x series before installing this version. Older hosts are no longer supported. Start a new Pi session after upgrading the router.

## [0.9.1] - 2026-09-25

### Changed

- Unpinned routing skips a route whose context window cannot hold the conversation at 90% fill, so a smaller model no longer silently drops old turns. If no route fits, the largest windows stay eligible and truncation still applies. A pin keeps its tier and truncates as before.
- A tool continuation that cannot reuse its record, for example after a context transform rewrites older history, keeps the model that issued the tool calls in its recorded tier instead of switching to the baseline mid-loop. A pin or budget decision still wins.

## [0.9.0] - 2026-09-24

### Upgrade requirements

- An unsupported thinking effort now runs at the nearest supported level, as in Pi: the next higher level, else the next lower level. Before, the router skipped that model and used its fallback, or found no route. For example, `/router thinking off` now runs `gpt-6-astra` at `minimal` and `claude-opus-5-5` at `low`.
- Only `thinkingLevels` declared on a tier or its model alias limit effort. Undeclared tiers are no longer limited to `low`, `medium`, and `high`, so `xhigh` and `max` run on models that support them.
- A tier whose primary model is ineligible now offers its first eligible fallback to Jev and the Pi classifier. Some profiles that bypassed advice with a single candidate now request advice.

### Changed

- `/router thinking` and Pi's thinking selector name each tier that runs another level, for example `high runs at minimal`.
- Pi's footer and thinking selector show the level that runs, including after a fallback. The router model lists `xhigh` and `max` only when a route runs them.

### Fixed

- Keep `jev`, `classifier`, or `pinned` as the decision source when routing chooses a fallback model on the first attempt. Only a mid-stream fallback reports `fallback`.
- Record a fully failed generation chain in `/router log` with a `[failed]` flag. `/router log` now shows the `[fallback]`, `[budget-limit]`, and `[failed]` flags.
- Keep the base profile, with a warning, when a project configuration overrides it with a non-object value.
- Warn on a `fallbacks` value that is not an array and on fallback entries that are not strings.
- Report Jev probability selection of a fallback-served baseline as a Jev choice. This removes the 0.8.0 known limitation.

## [0.8.0] - 2026-09-24

### Upgrade requirements

- Rename profiles that contain whitespace, have an empty name, or match `pin`, `thinking`, `log`, `widget`, `off`, `reload`, or `help`. These names are now ignored with a warning. Retired command names remain valid profile names.
- Budgets and model capacities must be positive, finite numbers. Invalid values are ignored with a warning.

### Fixed

- Preserve signed Google-family tool continuations by API, including Vertex, Gemini CLI, provider aliases, and text signatures. Do not replay them on another model during fallback.
- Remember the successful fallback when a reused same-turn route fails. Later reuse no longer returns to the failed primary.
- Honor standard `Retry-After` seconds and HTTP dates. Skip retries whose required delay exceeds the remaining advisory budget.
- Keep Jev abstention mass at the actual baseline tier, including when only an explicit generation fallback is eligible in that tier.
- Use own-property lookups for profile state. Profiles such as `constructor`, `toString`, and `hasOwnProperty` no longer inherit false pins or overrides.
- Persist the newest 50 debug decisions when otherwise-identical, zero-cost decisions rotate the history buffer.

### Documentation and release process

- Refresh the README, user guide, architecture, release procedure, and dated usage evidence.
- Clarify that user and project configuration can select the optional Pi classifier. It sends bounded recent text through Pi, separately from Jev approval.
- Generate GitHub release titles from the exact version tag.

### Known limitation

- Diagnostics can label probability-based selection of a fallback-only baseline as abstention and display the selected candidate's probability. Generation still uses the correct baseline.

## [0.7.1] - 2026-09-23

### Fixed

- Count reported generation costs from pre-content errors before trying a fallback, including chains that ultimately fail. Attempts without terminal usage remain unknown rather than claiming a complete request cost.
- Scope advice, single-flight and continuation keys to the caller's Pi session. Identical transcripts from different sessions no longer share routing advice; the provider's original `sessionId` is preserved.
- Refresh generation diagnostics after completion without letting a stale UI prevent state persistence. Reusing a route never reuses old generation counters.

### Added

- Status, widget and decision-log diagnostics for input, output, cache-read/cache-write tokens, model transitions, truncation, attempts and reported catalog cost. Detailed footer mode adds cache counters; compact mode is unchanged.
- Observational stay/switch comparisons using the same measured token workload, including output, under all-cache-read and all-new-input scenarios. Missing/placeholder tariffs and router-truncated contexts suppress estimates. These are list-price scenarios, not predicted savings or billing guarantees; no switching policy changes.
- Allowlisted, branch-safe persistence of generation metrics. No session IDs, prompt text, credentials, physical cache-warmth claims or extra network calls are added.

## [0.7.0] - 2026-09-22

### Behavior change

- A Choice below `confidenceThreshold` is not discarded. The router selects the lowest tier whose cumulative probability reaches `probabilityThreshold` (default 0.8). Abstention mass counts for the baseline tier when that tier has a primary candidate. Version 0.8.0 corrects fallback-only baseline handling.
- Each Jev tier is a structured Choice option with `covers`, `notFor` and `examples`. The instructions are a structured object that names the state fields.
- The router retries one transient Jev status (`408`, `429`, `5xx`) inside the existing total budget. This version handles `retry-after-ms`; standard `Retry-After` seconds and HTTP dates are corrected in 0.8.0. Permanent statuses and cancellation are not retried.
- The response validator accepts omitted zero-mass options and two-decimal rounding.
- The request token estimate adds 400 tokens of headroom instead of 200.

### Removed

- The `low-confidence` outcome. Debug output shows `selected`, `basis`, `route-p` and `route-threshold` instead.
- The `/router` verbs `status`, `profile`, `fix`, `disable`, `debug`, `?` and per-tier `thinking`. A removed verb prints its replacement and does nothing.

### Added

- `jev.probabilityThreshold`, `jev.retry.maxAttempts`, `jev.retry.backoffMs` and `classifierModel.timeoutMs`. Defaults are unchanged.
- The `/router` verbs `off`, `log [on|off|clear]` and argument-free `widget`. Top-level completion lists verbs and profile names.
- A skipped advisor records `bypassReason` and the footer shows it: `advice skipped: pinned high`, `over budget`, `only high eligible`, `tool turn`.
- An `invalid-response` names the failing local check. Remote text is not retained.

### Documentation

- `docs/README.md` is the index. `docs/jev-advisor.md` holds the Jev guide. `docs/research/` holds dated experiment reports. `docs/archive/` holds superseded reports. File names are lowercase.
- Parallel Noul questions were tested and not added. See `docs/research/jev-routing-policy.md`.

## [0.6.5] - 2026-09-22

- The router now sends structured Jev state for the current request, recent dialogue, and optional tool evidence.
- Long excerpts keep their beginning and end. The router does not create a summary.
- The configuration now uses estimated-token budgets only. Character-budget keys are not accepted.
- The defaults select two prior turns, 500 dialogue tokens, and 250 tokens from the last native-error result.
- Empty tool-call messages do not consume dialogue slots. A successful result prevents reuse of an older error.
- A conservative multilingual estimate replaces character limits. Debug output compares local estimates with Jev `usage.input_tokens`.
- The router rejects a request above 28000 estimated tokens. This value is below Jev's 32k state-and-question limit.
- The generation context and the Pi classifier are unchanged.
- All 528 tests pass. The validation report includes live turns, controlled replays, multilingual calibration, and known limits.

## [0.6.4] - 2026-09-21

- Prefer quality-first Jev advice: use frontier reasoning when it can materially improve correctness or reduce rework, not only when weaker models are incapable. Keep straightforward tasks on micro/low; confidence thresholds and deterministic safeguards are unchanged.
- Explain footer outcomes directly: selected tier, low confidence → baseline, no tier chosen → baseline, or timeout → baseline. Hide abstention scores in compact mode; label them explicitly in widget/debug output.
- Add `/router debug stats`: unique HTTP requests, advised tiers, outcome rates and median latency within retained history. Local request IDs prevent shared calls, cached routes and tool continuations from inflating counts.
- Fix debug history retention (50, not 12) and stop collecting new history when debug is off. Preserve the latest route and existing history; clear/reset and resume remain branch-safe.
- Document opt-in `baselineTier: "high"` for quality-first fallback. Confident micro/low choices, pins, capabilities and budget policy still apply. Existing profiles are not rewritten automatically.
- Validate 24 real prompts through Pi/agterm: 10 Astra and 14 Luna generations, including repeated simple → complex → simple transitions, follow-ups, low-confidence fallback and abstention. Publish the task corpus and validation report.

## [0.6.3] - 2026-09-21

- Share same-turn Jev requests and original deadlines; reuse the actual advised route instead of reverting to baseline. One cancelled waiter no longer cancels its peers.
- Describe tier capabilities and focus Jev on the latest user request, without adding local task heuristics, extra context or lower confidence thresholds.
- Distinguish low confidence, uncertainty, HTTP/network errors, invalid responses and deadlines. Retain validated choice, confidence, probability, request timing and reuse provenance in branch-safe session/debug snapshots.
- Add `ui.statusLine`: informative `compact` default and opt-in `detailed`. Widget/status/debug expose full Jev metrics without credentials, request text or remote explanations.

## 0.6.2 - 2026-09-21

- Increase the default Jev timeout from 750 ms to 1500 ms. User-level `jev.timeoutMs` now sets the total advisory budget without the previous hidden 750 ms cap or an arbitrary upper cap. Positive finite values within Node's timer range are accepted, including 4000 and 5000 ms. Existing explicit shorter timeouts remain valid.
- Fix delayed Pi thinking-display events being mistaken for user changes and overriding every routing tier. Internal display updates now preserve configured per-tier effort; explicit user overrides still apply.
- Keep privacy opt-in, confidence validation, caller cancellation, and direct baseline fallback unchanged. No additional advisory requests or retries.
- Add regression coverage for delayed valid Jev responses, configurable deadlines, internal thinking events, and Astra/Luna candidate selection. Align configuration examples and operator documentation.

## 0.6.1 — 2026-09-21

- Add compact human-readable route provenance to the Pi footer, widget and `/router status`: `🧭 Jev ✓` means Jev selected the route, `🧭 Jev ↪ base` means Jev ran but the local baseline was used, and no marker means Jev was not involved.
- Track closed route-guidance outcomes across Jev, classifier, bypass and baseline paths, including reusable tool continuations and explicit generation fallbacks without persisting remote text or credentials.
- Keep the normal footer uncluttered for turns without external route guidance; retain latency only as a short widget/status diagnostic.
- Add regression coverage for UI rendering, persistence compatibility, advisor fallback, continuation inheritance and privacy boundaries.

## 0.6.0 — 2026-09-21

- Add the optional `micro` tier with `off` thinking by default; all four tiers are configured model/effort choices, not security permissions. Existing three-tier and partial profiles remain supported.
- Replace keyword routing, task-size heuristics and phase inference with an eligible deterministic baseline. Add optional per-profile `baselineTier`; otherwise prefer medium, high, low, micro after capability filtering. Deprecated `rules` and `phaseBias` still load but are ignored with a value-free warning; remove them from configuration.
- Honor pins without prompt-derived promotion. Keep a soft generation-cost budget that prefers eligible medium-or-lower tiers for unpinned requests; advisor costs are excluded. Revalidate input and exact effort for every generation/fallback target.
- Add opt-in Jev System One Choice advice with user-only credentials, explicit profile privacy approval, bounded recent user/assistant/tool text, validated primary candidate IDs and no retry. Failure/uncertainty goes directly to baseline, not a classifier cascade.
- Cap Jev at 750 ms within the remaining 1500 ms advisory budget. The separate optional Pi classifier path retains its 10-second bound and supports all four tiers. Pins, budget policy, single candidates and tool continuations bypass advisors; caller abort prevents generation.
- Reuse validated bounded per-turn routes across interleaved tool continuations without private authentication APIs. Pi owns authentication and tool permissions; provider identity is not backend-login attestation.
- Persist only allowlisted decision metadata and closed reason codes; map obsolete sources to legacy, preserving pins/cost/settings. Keep advisor secrets, request text and raw responses out of router state and UI.
- Document private chezmoi/1Password rendering, external-data approval, deprecated configuration, fallback limits and verification boundaries. No work profile is enabled automatically.

## 0.5.2 — 2026-09-20

- Fix context trimming so preserved system instructions count toward the actual token estimate.
- Display the thinking level used by the completed route, not a pending profile override.
- Separate classifier, context extraction and pure routing modules; share one runtime state adapter across provider and commands.
- Validate raw configuration at the boundary and enable strict TypeScript indexing, optional-property and unused-code checks.
- Add focused Biome async-safety, import-order, cycle and Node import rules.
- Use Vitest worker threads for the small suite; remove arbitrary test sleeps and obvious test comments while preserving the full assertion set.
- Align package metadata, architecture documentation and release instructions.

## 0.5.1 — 2026-09-20

- Delegate generation and classification through Pi's native model registry instead of duplicating auth/dispatch logic. Cover keyless and headers-only auth, native providers and credential URLs with in-memory SDK integration tests.
- Retry only before output; preserve aborts and partial output, reject unterminated streams, and record the actual fallback model.
- Use each attempted model's context limit and trim complete turns without discarding system messages or orphaning tool results.
- Resolve classifier choices against partial profiles, bound classifier requests, and reject malformed/error responses.
- Deep-copy and validate persisted state; reset snapshot deduplication across branches.
- Validate rule keywords and malformed profiles; avoid inherited-name lookups and respect non-reasoning tier declarations.
- Reject invalid debug/widget options, fix thinking completions, and avoid success notifications after failed switches.
- Replace sleep-based stream tests with real event streams; share typed fixtures and keep test helpers out of npm artifacts.
- Fail closed on npm registry lookup errors other than a missing version. Document the release and provenance verification procedure.

## 0.5.0 — 2026-09-20

This is the first release of the independently maintained `@alexeiled/pi-model-router` fork.

- Require Pi `0.86.0` or newer and test against the synchronized Pi 0.86.0 packages.
- Upgrade development tooling to TypeScript 7 and Vitest 5.
- Replace Prettier with pinned Biome 2.5.14 for lint, formatting, and import-order checks. Enforce the same read-only checks in CI, releases, and before publishing.
- Preserve the last selected router profile across new Pi sessions.
- Dispatch registered custom-provider streams when Pi exposes a provider-specific stream.
- Accept headers-only authentication used by providers such as Kimi Code OAuth.
- Apply credential-specific provider base URLs when Pi exposes them.
- Keep classifier requests isolated from the main conversation system prompt and tools.
- Ignore the startup thinking-level event emitted by newer Pi versions instead of turning it into a router-wide override.
- Keep the original MIT license and upstream attribution.
