# Opt-in 0.26 profiles

These are standalone **user** configurations, not defaults, migrations or project permissions. From a source checkout, review one JSON file and merge only the desired entries into your Pi agent directory's `model-router.json`. Do not overwrite an existing file or copy approvals you don't intend to grant. Reload and choose the named profile. No file enables a classifier. A provider in Pi's built-in catalog is not proof of account access, pricing or availability; an unavailable tier can disappear. Check live routes before relying on a pin.

| File | Profiles and intended use |
| --- | --- |
| [auto-balanced.json](auto-balanced.json) | `balanced`: **Auto**, balanced mode. Illustrative **operator ratings**, not measurements, benchmarks or recommendations. Replace the `operator*` aliases' `capability` values with your judgments. The generic tiers use Luna, Terra and Sol 6.1. A low-tier docs cell uses Luna at medium effort. |
| [codex.json](codex.json) | `codex` with the default activity ladder, or `premium-astra` with an explicit high Astra 6.3 cell. |
| [anthropic.json](anthropic.json) | `anthropic` with activity defaults, or `opus` with Opus 5.6 at high. |
| [mixed.json](mixed.json) | `mixed`: Shadow with example declarations for plan and credits. Set billing to your own arrangement. The cold credits threshold affects the hypothetical Auto decision, **not** Table execution or the bill. Both providers can see history when you switch. |
| [deepseek.json](deepseek.json) | `deepseek`: Flash and V4 Pro. The tested catalog's Pro entry is text-only. |
| [glm.json](glm.json) | `glm`: GLM-5.4 with **GLM-5.3-Flash** at low, not a guessed 5.4 Flash ID. |
| [minimax.json](minimax.json) | `minimax`: M4 with M3.1 Flash at low. IDs are case-sensitive. |
| [kimi.json](kimi.json) | `kimi`: one K3.1 Pro backend at different efforts. `requiresOwnHistory` is an explicit operator restriction. Start fresh; with this metadata loaded, do not switch into or out of its assistant history, even via a pin. |
| [classifiers.json](classifiers.json) | `classifier-demo`: text-only advice example with a **disabled** selector and seven exact examples of approvals. Keep **only** the desired reference in `advisor.models` for this profile before enabling. |

For `balanced`, the advisor is both disabled and unapproved. It runs the eligible baseline (normally medium Terra), **not** a score-driven upgrade. To opt in, choose a registered classifier, set top-level `advisor.model`, put just that exact string in `profiles.balanced.advisor.models` and only then set `advisor.enabled` to `true`. Selected text can be private and classification may incur charges. With synthetic medium/docs advice in the offline test, the declared docs rating lets Auto serve the less expensive Luna instead. That is a policy example, not evidence of equal quality or savings.

## Catalog checks

Pi 1.11.0 lists Sonnet and Opus 5.6. If a provider does not register those models, the affected cells are ineligible.

Before the current preset refresh, public Pi 1.10.0 built-ins resolved all 11 profiles' 92 normalized balanced cells (including activity cells), with the requested efforts, and all seven text classifiers. The repository lockfile at the time of this check (Pi 1.5.2) resolved 76 cells and six classifiers. These references were present in 1.10.0 but absent from 1.5.2:

- `openai-codex/gpt-6.2-sol`, `openai-codex/gpt-6.3-astra`
- `zai/glm-5.4`, `minimax/MiniMax-M4`
- `openrouter/cloudflare/clef-2` (not the direct Workers AI provider)

Both catalogs list `openrouter/baseten/joey-1` and `openrouter/baseten/elephant-1` as classifiers. Generation and classifier registrations are distinct even when names overlap. No credentials, catalog refresh, generation or classification service was used for these checks. See the [offline evaluation protocol](../../testing/evaluation-026/README.md).
