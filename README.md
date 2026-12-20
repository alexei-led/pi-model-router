# pi-model-router

[![CI](https://github.com/alexei-led/pi-model-router/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alexei-led/pi-model-router/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40alexeiled%2Fpi-model-router)](https://www.npmjs.com/package/@alexeiled/pi-model-router)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Keep one `router/<profile>` selected in [Pi](https://github.com/earendil-works/pi/tree/main/packages/coding-agent).
The extension delegates each request to an eligible model and reasoning level from that profile.
Without an approved classifier, it uses a local baseline, not prompt-word scoring.

[Install](#install) · [First profile](docs/user-guide.md#first-profile) · [Commands](docs/user-guide.md#command-reference) · [Upgrade or roll back](docs/user-guide.md#upgrade-to-026-or-roll-back)

## Choose how to route

| Engine | What runs |
| --- | --- |
| **Table** (default) | The eligible table route after advice or baseline selection and policy checks. |
| **Shadow** | Table, plus a local comparison with what Auto would select after movement checks. No extra classifier or generation call. |
| **Auto** (opt-in) | With fresh accepted advice, rank eligible routes using your capability ratings, billing declarations and Pi catalog estimates. No ratings? Prefer the permitted Table choice. |

The profile name `auto` does **not** enable Auto. Check `/router engine`.
[Try Shadow, then Auto](docs/user-guide.md#try-shadow-then-auto) with an explicitly approved classifier and the [opt-in profiles](docs/examples/router-026/README.md).
Inspect `/router candidates` before changing engines. Switching providers can send conversation history to a different service.

- [Modes](docs/routing-modes.md) are independent: `cost`, `balanced` (default) and `quality` set preferred model/effort pairs before selection.
- [Activity routes](docs/activity-routing.md) specialize code, debug, explore, plan, review, ops and docs. Recognized OpenAI and Claude profiles get defaults unless disabled.
- [Fallbacks and holds](docs/user-guide.md#configure-fallbacks) limit retries to explicit eligible attempts before output. Pi owns credentials and tool permissions.
- [Offline replay](docs/user-guide.md#export-a-decision-replay) compares decisions, not answer quality or savings. [Costs and cache estimates](docs/user-guide.md#read-costs-and-cache-data) are not bills. Classification can add latency and charges outside the generation budget.

## Optional routing advice

Select one text classifier registered in Pi, for example Joey, Elephant, Jev, Clef or OpenAI Decisions.
It reads bounded text and advises on demand and, when relevant, the goal and phase.
The selected generation model produces the answer, not the advisor.

```mermaid
flowchart LR
    Task["Your task"] --> Router["Pi model router"]
    Advisor["Configured Pi classifier"] -.-> Router
    Router --> Light["Micro / low"]
    Router --> Strong["Medium / high"]
    Light --> Answer["Answer and tool calls"]
    Strong --> Answer
    classDef policy fill:#dbeafe,stroke:#2563eb,color:#0f172a
    classDef advisor fill:#fef3c7,stroke:#b45309,color:#451a03
    classDef generation fill:#dcfce7,stroke:#15803d,color:#14532d
    class Router policy
    class Advisor advisor
    class Light,Strong generation
```

Configure classifier credentials in Pi and approve its exact `provider/model` reference per profile. Credential masking is best effort. Selected text can still contain private data. Without an advisor, it uses a compatible local route.
[Supported models, credentials and configuration →](docs/classifier-advisor.md)

The [reference config](model-router.example.json) selects pinned Jev 1.16 but leaves advice disabled until you opt in.
Missing catalog entries need a Pi provider extension; the [optional catalog example](docs/classifier-advisor.md#1-register-missing-classifier-entries) requires Pi 1.3+.
The router never combines classifiers or fails over to another one.

## Adjust one turn

Start your prompt with `morethink` or `lessthink` to move one supported effort level, `highthink` or `lowthink` to move one eligible tier, or `maxthink` or `nothink` to use the highest or lowest eligible tier. Or queue `/router effort up` or `/router effort down` for the next user turn. An explicit keyword wins and consumes the queue. [Prompt controls and limits →](docs/user-guide.md#adjust-one-turn-with-a-prompt-keyword)

## Inspect routing in Pi

Run **`/router`** for five tabs: **Now · Routes · Classifier · Usage · Settings**.
Open any tab with `/router routes`, `/router classifier`, `/router usage` or `/router settings`.
`/router status` returns short text.
The two-line strip is on in new sessions. `/router widget` switches to a quiet footer status instead.

Earlier inspector layout (Pi 1.5 in agterm, illustrative models; 0.26 also shows engine and decision details):

```text
╭──────────────────────────────────────────────────────╮
│ Router / auto                                        │
│ ›Now | Routes | Classifier | Usage | Settings        │
│ ▂▄ GLM 5.3 Flash · low ⏵ pinned                      │
│ zai/glm-5.3-flash · effort low                       │
│ Pinned route                                         │
│ balanced (default) · bypassed by pin · /router mode  │
│                                                      │
│ Recent · 2                                           │
│ Observed: ▂▄▆ MiMo V2.6 Flash · high · baseline      │
│ Model switch: ▂▄▆ MiMo V2.6 Flash · high → ▂▄ GLM    │
│ 5.3 Flash · low · pinned                             │
│ Why this route? | Done                               │
╰──────────────────────────────────────────────────────╯
```

The bars `▂ ▂▄ ▂▄▆ ▂▄▆█` name the tier, `micro` to `high`, on every surface.
Use **Details** in Routes to expand activity overrides and fallbacks. **1–5** switches tabs except while entering numeric values or using a route picker.
[Inspector controls](docs/user-guide.md#native-inspector) · [Classifier setup](docs/classifier-advisor.md)

## A turn in Pi

This illustrative strip shows a low-tier choice after completion. It is not a routing promise or a latency benchmark.

```text
▂▄ GPT 6 Luna · low  = fits
auto · balanced (default) · classifier 807 ms
```

The model answers and calls tools. Periodic background reviews use bounded current-loop progress; a fresh recommendation can apply at the next request. Table can hold a costly switch, while strong relevant advice can override the estimate. Pins, consent and generation safeguards still apply.
[Switch policy and movement checks →](docs/routing-modes.md#tune-switching-policy)
[Read the status and take control →](docs/user-guide.md#understand-the-result)

A September 23–24, 2026 snapshot predating these engines covers 1,967 Pi responses across 25 sessions. It shows route use, not savings.
[See the chart, cost calculations, and limits →](docs/evaluation.md)

## Upgrading to 0.27.0

Restart Pi or run `/reload` after updating. Existing Auto selections use the
new effort-first and short-return checks; Table remains the default. No new
classifier approval or configuration migration is required. Use
`/router engine table` to select Table. Read [Auto ranking](docs/user-guide.md#how-auto-ranks-routes)
and the earlier [0.26 migration and rollback notes](docs/user-guide.md#upgrade-to-026-or-roll-back).

For older versions, see the [migration guide](docs/user-guide.md#migration).
It covers activity defaults, project-file limits, commands and retired classifier
settings. If you installed a separate classifier catalog, [update its copy](docs/classifier-advisor.md#1-register-missing-classifier-entries)
separately. Updating the router does not replace it.

## Install

Requires Pi **1.1.0 or later in the 1.x series** and Node.js **22.19.0+**.
Automated SDK/host gates run against Pi 1.5.2; the supported minimum remains Pi 1.1.0. The [0.15 native TUI checks](docs/testing/router-observability-015-acceptance.md) use Pi 1.3.0 in agterm. The optional classifier-catalog example requires Pi 1.3+.

```sh
pi install npm:@alexeiled/pi-model-router
```

Then start a new Pi session.
[Create a profile with your available models →](docs/user-guide.md#first-profile)

If you use the upstream package, remove it first. Both packages register the `router` provider.

---

Independent fork of [Ye Liu's pi-model-router](https://github.com/yeliu84/pi-model-router), with the original MIT license and attribution.
