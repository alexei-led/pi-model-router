import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { parseCanonicalModelRef } from './domain';
import type {
  RouterActivity,
  RouterMode,
  RouterProfile,
  RouterTier,
} from './types';
import { ROUTER_ACTIVITIES, ROUTER_TIERS } from './types';

type PresetRow = readonly [
  readonly [string, ThinkingLevel],
  readonly [string, ThinkingLevel],
  readonly [string, ThinkingLevel],
  readonly [string, ThinkingLevel],
];
export type ActivityPresetFamily = 'openai' | 'anthropic';
const LUNA = 'gpt-6-luna';
const SOL = 'gpt-6.2-sol';
const TERRA = 'gpt-6.1-terra';
const ASTRA = 'gpt-6.3-astra';
const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-6';
const OPUS = 'claude-opus-5-6';

// Derived starting policies, not measured equivalence. Sources and limits:
// docs/activity-routing.md. Keep transport and effort support owned by Pi.
export const ACTIVITY_PRESETS = {
  openai: {
    code: [
      [LUNA, 'low'],
      [LUNA, 'high'],
      [TERRA, 'high'],
      [SOL, 'medium'],
    ],
    debug: [
      [LUNA, 'medium'],
      [LUNA, 'high'],
      [TERRA, 'medium'],
      [SOL, 'medium'],
    ],
    explore: [
      [LUNA, 'low'],
      [LUNA, 'high'],
      [TERRA, 'medium'],
      [SOL, 'medium'],
    ],
    plan: [
      [LUNA, 'medium'],
      [LUNA, 'high'],
      [SOL, 'medium'],
      [SOL, 'medium'],
    ],
    review: [
      [LUNA, 'medium'],
      [LUNA, 'high'],
      [SOL, 'medium'],
      [SOL, 'medium'],
    ],
    ops: [
      [LUNA, 'low'],
      [LUNA, 'high'],
      [TERRA, 'medium'],
      [SOL, 'medium'],
    ],
    docs: [
      [LUNA, 'low'],
      [LUNA, 'high'],
      [TERRA, 'medium'],
      [SOL, 'medium'],
    ],
  },
  anthropic: {
    code: [
      [HAIKU, 'medium'],
      [SONNET, 'high'],
      [SONNET, 'high'],
      [OPUS, 'medium'],
    ],
    debug: [
      [HAIKU, 'high'],
      [SONNET, 'high'],
      [SONNET, 'medium'],
      [OPUS, 'medium'],
    ],
    explore: [
      [HAIKU, 'medium'],
      [HAIKU, 'high'],
      [SONNET, 'medium'],
      [OPUS, 'medium'],
    ],
    plan: [
      [HAIKU, 'high'],
      [SONNET, 'high'],
      [SONNET, 'medium'],
      [OPUS, 'medium'],
    ],
    review: [
      [HAIKU, 'high'],
      [SONNET, 'high'],
      [OPUS, 'medium'],
      [OPUS, 'medium'],
    ],
    ops: [
      [HAIKU, 'medium'],
      [HAIKU, 'high'],
      [HAIKU, 'high'],
      [OPUS, 'medium'],
    ],
    docs: [
      [HAIKU, 'medium'],
      [HAIKU, 'high'],
      [SONNET, 'medium'],
      [OPUS, 'medium'],
    ],
  },
} as const satisfies Record<
  ActivityPresetFamily,
  Record<RouterActivity, PresetRow>
>;

/** The current example ladder; matching does not rewrite generic declarations. */
const OPENAI_DEFAULT_LADDER = {
  micro: [LUNA, 'off'],
  low: [LUNA, 'high'],
  medium: [TERRA, 'medium'],
  high: [SOL, 'medium'],
} as const;

/** Model-first defaults only. Custom cells retain the generic mode transform. */
export const openaiModePreference = (
  tier: RouterTier,
  mode: RouterMode,
  activity?: RouterActivity,
): readonly [string, ThinkingLevel] | undefined => {
  if (tier === 'micro' || mode === 'balanced') return undefined;
  if (mode === 'cost') {
    if (tier === 'low') return [LUNA, 'medium'];
    const reasoning = activity && ['plan', 'review'].includes(activity);
    if (tier === 'medium')
      return reasoning
        ? [SOL, 'medium']
        : [TERRA, activity === 'code' ? 'high' : 'medium'];
    return activity && ['explore', 'docs', 'ops'].includes(activity)
      ? [TERRA, 'medium']
      : [TERRA, 'xhigh'];
  }
  if (tier === 'low') return [TERRA, 'medium'];
  if (tier === 'high') return [SOL, 'high'];
  return [
    SOL,
    activity && ['code', 'debug', 'plan', 'review'].includes(activity)
      ? 'high'
      : 'medium',
  ];
};

export const isOpenAIDefaultLadder = (profile: RouterProfile): boolean =>
  ROUTER_TIERS.every((tier) => {
    const route = profile[tier];
    const [id, thinking] = OPENAI_DEFAULT_LADDER[tier];
    return (
      !route ||
      (parseCanonicalModelRef(route.model).modelId === id &&
        (route.thinking === thinking ||
          // The previous example used Sol/high. Keep its balanced pair intact.
          (tier === 'high' && route.thinking === 'high')))
    );
  });

const RECOGNIZED_IDS: Record<ActivityPresetFamily, readonly string[]> = {
  openai: [LUNA, TERRA, SOL, ASTRA, 'gpt-6.1-sol', 'gpt-6-sol'],
  // Recognize older IDs for migration without rewriting generic routes.
  anthropic: [
    HAIKU,
    SONNET,
    OPUS,
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-haiku-4-5',
  ],
};

export const activityPresetFor = (
  profile: RouterProfile,
): { family: ActivityPresetFamily; provider: string } | undefined => {
  const refs = ROUTER_TIERS.flatMap((tier) => {
    const route = profile[tier];
    return route ? [parseCanonicalModelRef(route.model)] : [];
  });
  const first = refs[0];
  if (
    !first ||
    first.provider === 'router' ||
    refs.some((ref) => ref.provider !== first.provider)
  )
    return undefined;
  const family = (['openai', 'anthropic'] as const).find((name) =>
    refs.every((ref) => RECOGNIZED_IDS[name].includes(ref.modelId)),
  );
  return family ? { family, provider: first.provider } : undefined;
};

export const presetActivityDeclarations = (
  profile: RouterProfile,
  family: ActivityPresetFamily,
  provider: string,
): Record<
  RouterActivity,
  Partial<Record<RouterTier, { model: string; thinking: ThinkingLevel }>>
> =>
  Object.fromEntries(
    ROUTER_ACTIVITIES.map((activity) => [
      activity,
      Object.fromEntries(
        (['micro', 'low', 'medium', 'high'] as const).flatMap((tier, index) => {
          const entry = ACTIVITY_PRESETS[family][activity][index];
          return profile[tier] && entry
            ? [[tier, { model: `${provider}/${entry[0]}`, thinking: entry[1] }]]
            : [];
        }),
      ),
    ]),
  ) as Record<
    RouterActivity,
    Partial<Record<RouterTier, { model: string; thinking: ThinkingLevel }>>
  >;
