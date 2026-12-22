import { readFileSync } from 'node:fs';
import type { Api, Context, Model } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { beforeAll, describe, expect, it } from 'vitest';
import { normalizeConfig } from './config';
import { type EngineInput, selectEngineRoute } from './engine/selection';
import { prepareRouterRequest } from './provider-request';
import { createProviderTurnCache } from './provider-turns';
import { buildRouteMatrix } from './routing';
import { message, model, required } from './test/fixtures';
import { runtimeCosts } from './test/runtime-catalog';
import type {
  RawRouterConfig,
  RouterMode,
  RouterThinkingByTier,
  RouterTier,
  RoutingDecision,
} from './types';
import { ROUTER_ACTIVITIES, ROUTER_MODES, ROUTER_TIERS } from './types';

/** Current runtime tariffs with the supported SDK's public model shape. */
const unsupported = { off: null, minimal: null } as const;
const extended = { xhigh: 'xhigh', max: 'max' } as const;
const catalog: Model<Api>[] = [
  // Synthetic 5.6 tariffs exercise route behavior; they are not catalog prices.
  ...(['opus', 'sonnet', 'haiku'] as const).map((family) =>
    model(`claude-${family}-5-6`, {
      provider: 'anthropic',
      cost: required(runtimeCosts[`claude-${family}-5-5`]),
      thinkingLevelMap: { ...unsupported, ...extended },
      contextWindow: 1_000_000,
    }),
  ),
  model('gpt-6.3-astra', {
    provider: 'openai-codex',
    cost: { input: 3, output: 15, cacheRead: 0.1, cacheWrite: 1 },
    thinkingLevelMap: { off: null, ...extended },
    contextWindow: 500_000,
  }),
  model('claude-opus-5-5', {
    provider: 'anthropic',
    cost: required(runtimeCosts['claude-opus-5-5']),
    thinkingLevelMap: { ...unsupported, ...extended },
    contextWindow: 1_000_000,
  }),
  model('claude-sonnet-5-5', {
    provider: 'anthropic',
    cost: required(runtimeCosts['claude-sonnet-5-5']),
    thinkingLevelMap: { ...unsupported, ...extended },
    contextWindow: 1_000_000,
  }),
  model('claude-haiku-5-5', {
    provider: 'anthropic',
    cost: required(runtimeCosts['claude-haiku-5-5']),
    thinkingLevelMap: { ...unsupported, ...extended },
    contextWindow: 1_000_000,
  }),
  model('claude-haiku-4-5', {
    provider: 'anthropic',
    cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    contextWindow: 200_000,
  }),
  model('gpt-6.1-terra', {
    provider: 'openai-codex',
    cost: required(runtimeCosts['gpt-6.1-terra']),
    thinkingLevelMap: { minimal: null, ...extended },
    contextWindow: 500_000,
  }),
  model('gpt-6.2-sol', {
    provider: 'openai-codex',
    cost: required(runtimeCosts['gpt-6.2-sol']),
    thinkingLevelMap: { off: null, ...extended },
    contextWindow: 500_000,
  }),
  model('gpt-6-luna', {
    provider: 'openai-codex',
    cost: required(runtimeCosts['gpt-6-luna']),
    thinkingLevelMap: extended,
    contextWindow: 272_000,
  }),
];
const findModel = (provider: string, id: string) =>
  catalog.find((entry) => entry.provider === provider && entry.id === id);

const JEV = 'typesafe/jev-1.16.0';
type ConfigFile = RawRouterConfig & { advisor?: Record<string, unknown> };
const reference: ConfigFile = JSON.parse(
  readFileSync(
    new URL('../model-router.example.json', import.meta.url),
    'utf8',
  ),
);
/** The reference configuration, plus the user's claude-* and openai-* profile shapes. */
const PROFILES = {
  'reference/personal': { config: reference, profile: 'personal' },
  'reference/work': { config: reference, profile: 'work' },
  'reference/openai': { config: reference, profile: 'openai' },
  'user/claude': {
    profile: 'claude',
    config: {
      profiles: {
        claude: {
          advisor: { models: [JEV] },
          high: { model: 'anthropic/claude-opus-5-5', thinking: 'high' },
          medium: { model: 'anthropic/claude-sonnet-5-5', thinking: 'medium' },
          low: { model: 'anthropic/claude-sonnet-5-5', thinking: 'low' },
          micro: { model: 'anthropic/claude-haiku-4-5', thinking: 'off' },
          activities: {
            code: {
              medium: {
                model: 'anthropic/claude-opus-5-5',
                thinking: 'medium',
              },
            },
          },
        },
      },
    },
  },
  'user/openai': {
    profile: 'openai',
    config: {
      profiles: {
        openai: {
          advisor: { models: [JEV] },
          high: { model: 'openai-codex/gpt-6.2-sol', thinking: 'xhigh' },
          medium: { model: 'openai-codex/gpt-6.2-sol', thinking: 'medium' },
          low: { model: 'openai-codex/gpt-6-luna', thinking: 'medium' },
          micro: { model: 'openai-codex/gpt-6-luna', thinking: 'off' },
          activities: {
            code: {
              medium: { model: 'openai-codex/gpt-6-luna', thinking: 'high' },
            },
          },
        },
      },
    },
  },
} satisfies Record<string, { config: ConfigFile; profile: string }>;
type ProfileKey = keyof typeof PROFILES;

const OUTCOMES = ['none', ...ROUTER_TIERS, 'uncertain', 'invalid'] as const;
type Outcome = (typeof OUTCOMES)[number];
const ACTIVITIES = [...ROUTER_ACTIVITIES, 'uncertain'] as const;
const MODIFIERS = [
  'plain',
  'pin-medium',
  'effort-low',
  'budget',
  'escalation',
] as const;
type Modifier = (typeof MODIFIERS)[number];

type Classify = ExtensionContext['modelRegistry']['classify'];
const registry = (outcome: Outcome, activity: string) =>
  ({
    find: findModel,
    findOfType: () => ({
      type: 'classifier',
      provider: 'typesafe',
      id: 'jev-1.16.0',
      name: 'Jev',
      api: 'typesafe-system-one',
      baseUrl: 'https://fixture.invalid',
      input: ['text'],
      contextWindow: 64_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    classify: async (
      target: Parameters<Classify>[0],
      context: Parameters<Classify>[1],
    ) => {
      const route = context.questions.route;
      const ids = route?.type === 'choice' ? Object.keys(route.criteria) : [];
      const choice =
        outcome === 'invalid'
          ? 'not-a-candidate'
          : outcome === 'uncertain'
            ? 'uncertain'
            : (ids.find((id) => id.startsWith(`${outcome}|`)) ?? 'uncertain');
      return {
        api: target.api,
        provider: target.provider,
        model: target.id,
        timestamp: 1,
        stopReason: 'stop',
        answers: {
          ...(activity === 'ops'
            ? {
                phase: {
                  type: 'choice',
                  choice: 'execute',
                  confidence: 1,
                  probabilities: { execute: 1 },
                },
              }
            : {}),
          ...(route
            ? {
                route: {
                  type: 'choice',
                  choice,
                  confidence: 0.95,
                  probabilities: { [choice]: 1 },
                },
              }
            : {}),
          ...(context.questions.activity
            ? {
                activity: {
                  type: 'choice',
                  choice: activity,
                  confidence: 0.95,
                  probabilities: { [activity]: 1 },
                },
              }
            : {}),
        },
      };
    },
  }) as unknown as Pick<
    ExtensionContext['modelRegistry'],
    'find' | 'findOfType' | 'classify'
  >;

const toolLoop: Context['messages'] = [
  { role: 'user', content: 'Fix the failing parser test.', timestamp: 1 },
  ...(['bash', 'edit', 'bash'] as const).flatMap((toolName, index) => [
    message({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      stopReason: 'toolUse',
      content: [
        { type: 'toolCall', id: `c${index}`, name: toolName, arguments: {} },
      ],
    }),
    {
      role: 'toolResult' as const,
      toolCallId: `c${index}`,
      toolName,
      content: [
        {
          type: 'text' as const,
          text: toolName === 'edit' ? 'Applied' : 'FAIL parser.test.ts:12',
        },
      ],
      isError: toolName !== 'edit',
      timestamp: 2 + index,
    },
  ]),
];

const freezeFixture = (value: unknown): void => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeFixture(child);
    Object.freeze(value);
  }
};
const fixtureConfigs = new Map<
  string,
  {
    config: ReturnType<typeof normalizeConfig>['config'];
    profileName: string;
    profile: NonNullable<
      ReturnType<typeof normalizeConfig>['config']['profiles'][string]
    >;
  }
>();
const configFor = (key: ProfileKey, outcome: Outcome, modifier: Modifier) => {
  // Every route still runs through request preparation; immutable declarations need normalization only once.
  const cacheKey = JSON.stringify([
    key,
    outcome !== 'none',
    modifier === 'budget',
  ]);
  const cached = fixtureConfigs.get(cacheKey);
  if (cached) return cached;
  const { config, profile }: { config: ConfigFile; profile: string } =
    PROFILES[key];
  const normalized = normalizeConfig({
    ...config,
    advisor: { ...config.advisor, enabled: outcome !== 'none', model: JEV },
    ...(modifier === 'budget' ? { maxSessionBudget: 1 } : {}),
  }).config;
  const fixture = {
    config: normalized,
    profileName: profile,
    profile: required(normalized.profiles[profile]),
  };
  freezeFixture(normalized);
  fixtureConfigs.set(cacheKey, fixture);
  return fixture;
};
const thinkingOverridesFor = (
  modifier: Modifier,
): RouterThinkingByTier | undefined =>
  modifier === 'effort-low'
    ? Object.fromEntries(ROUTER_TIERS.map((tier) => [tier, 'low']))
    : undefined;

const decide = async (
  key: ProfileKey,
  outcome: Outcome,
  activity: string,
  mode: RouterMode,
  modifier: Modifier,
  start?: {
    messages: Context['messages'];
    lastDecision: RoutingDecision | undefined;
  },
): Promise<RoutingDecision> => {
  const { config, profileName, profile } = configFor(key, outcome, modifier);
  const resolved = { mode, source: 'profile' as const };
  const thinkingOverrides = thinkingOverridesFor(modifier);
  const base = {
    profileName,
    profile,
    config,
    getCurrentConfig: () => config,
    registry: registry(outcome, activity),
    ...(modifier === 'pin-medium'
      ? { pinnedTier: 'medium' as RouterTier }
      : {}),
    ...(thinkingOverrides ? { thinkingOverrides } : {}),
    mode: resolved,
    getCurrentMode: () => resolved,
    accumulatedCost: modifier === 'budget' ? 5 : 0,
    lastDecision: start?.lastDecision,
    cache: createProviderTurnCache(),
  };
  if (modifier === 'escalation')
    await prepareRouterRequest({
      ...base,
      context: { messages: toolLoop },
      identity: { turn: 'failing-turn', branch: ['b'] },
    });
  const messages: Context['messages'] = start?.messages ?? [
    ...(modifier === 'escalation' ? toolLoop : []),
    { role: 'user', content: 'Continue with the next change.', timestamp: 10 },
  ];
  return (
    await prepareRouterRequest({
      ...base,
      context: { messages },
      identity: { turn: 'next-turn', branch: ['b'] },
    })
  ).decision;
};

interface Row {
  key: ProfileKey;
  modifier: Modifier;
  outcome: Outcome;
  activity: string;
  decisions: Record<RouterMode, RoutingDecision>;
}

const pair = (d: RoutingDecision) =>
  `${d.tier} ${d.targetModelId}/${d.thinking}`;
const lever = (d: RoutingDecision) =>
  d.modeLever === 'model'
    ? ` (model from ${d.modeSourceTier})`
    : d.modeLever === 'effort'
      ? ' (effort)'
      : '';
const reason = (d: RoutingDecision) =>
  `${d.reasonCode}${d.escalatedFrom ? ` from ${d.escalatedFrom}` : ''}`;
const EFFORT_ORDER = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];
/** Input price first, then effort. */
const rank = (d: RoutingDecision): [number, number] => [
  required(findModel(d.targetProvider, d.targetModelId)).cost.input,
  EFFORT_ORDER.indexOf(d.thinking),
];
const atMost = (a: RoutingDecision, b: RoutingDecision) => {
  const [pa, ea] = rank(a);
  const [pb, eb] = rank(b);
  return pa < pb || (pa === pb && ea <= eb);
};

const rows: Row[] = [];
// Thousands of matrix decisions share setup; allow for instrumented CI under load.
beforeAll(async () => {
  for (const key of Object.keys(PROFILES) as ProfileKey[])
    for (const modifier of MODIFIERS)
      for (const outcome of OUTCOMES)
        for (const activity of outcome === 'none' ? ['-'] : ACTIVITIES) {
          const decisions = {} as Record<RouterMode, RoutingDecision>;
          for (const mode of ROUTER_MODES)
            decisions[mode] = await decide(
              key,
              outcome,
              activity,
              mode,
              modifier,
            );
          rows.push({ key, modifier, outcome, activity, decisions });
        }
}, 30_000);

const engineRows = () => {
  const inputFor = (
    modifier: Modifier,
    outcome: 'medium' | 'none' = 'medium',
  ) => {
    const row = required(
      rows.find(
        (entry) =>
          entry.key === 'reference/personal' &&
          entry.modifier === modifier &&
          entry.outcome === outcome &&
          entry.activity === (outcome === 'none' ? '-' : 'uncertain'),
      ),
    );
    return required(row.decisions.balanced.engine).input;
  };
  const scores = { micro: 0, low: 2, medium: 2, high: 3 };
  const rated = (input: EngineInput): EngineInput => ({
    ...input,
    candidates: input.candidates.map((c) => ({ ...c, score: scores[c.tier] })),
  });
  const plain = inputFor('plain');
  const fresh = rated(plain);
  const continuing = {
    ...fresh,
    continuing: true,
    incumbentId: required(
      fresh.candidates.find((c) => c.tier === 'high' && !c.cell),
    ).id,
    dwellRequests: 1,
  };
  const cases = [
    ['No classifier', rated(inputFor('plain', 'none'))],
    ['Pinned medium', rated(inputFor('pin-medium'))],
    ['Above soft budget', rated(inputFor('budget'))],
    ['Unrated', plain],
    ['Rated, new task', fresh],
    ['Rated, continuing from high without progress', continuing],
  ] as const;
  return cases.map(([label, input]) => {
    const table = selectEngineRoute(input);
    const shadow = selectEngineRoute({ ...input, engine: 'shadow' });
    const auto = selectEngineRoute({ ...input, engine: 'auto' });
    const tier = (id?: string) =>
      required(input.candidates.find((c) => c.id === id)).tier;
    return `| ${label} | ${tier(table.servedId)} | ${tier(shadow.servedId)} | ${tier(required(shadow.shadow).servedId)} | ${tier(auto.proposedId)} | ${tier(auto.servedId)} | ${input.bypass ?? auto.reason} |`;
  });
};

const markdown = (): string => {
  const lines = [
    '# Routing decision matrix',
    '',
    'Generated by `extensions/decision-matrix.test.ts`. Do not edit by hand:',
    'run `npx vitest run extensions/decision-matrix.test.ts -u` after a',
    'reviewed routing change.',
    '',
    '## Engine selection and movement',
    '',
    'One-step replays of the balanced `reference/personal` inputs below,',
    'with generic cells and a medium classifier answer when permitted.',
    'Except for Unrated, synthetic capability scores are micro 0, low 2,',
    'medium 2 and high 3. These are test inputs, not model ratings.',
    'Shadow selects Table and also reports what Auto would select after',
    'movement checks. Tiers are pre-delegation, not provider outcomes.',
    '',
    '| Scenario | Table | Shadow | Shadow prediction | Auto proposal | Auto selection | Auto reason |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...engineRows(),
    '',
    '## Table profiles and modes',
    '',
    'Each cell is `tier model/effort`, plus the mode lever that changed the',
    'configured pair. Prices and effort maps use the fixed test catalog; Astra and Claude 5.6 prices are synthetic.',
    'Classifier `none` is the no-classifier baseline path. Activities with',
    'the same result share one row.',
    '',
    'Modifiers: `pin-medium` pins medium; `effort-low` sets every tier effort',
    'to low; `budget` is above the soft budget; `escalation` follows a',
    'repeated tool failure with an edit between.',
  ];
  for (const key of Object.keys(PROFILES) as ProfileKey[]) {
    lines.push(
      '',
      `### ${key}`,
      '',
      '| Modifier | Classifier | Activity | cost | balanced | quality | Reason |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    );
    const groups = new Map<string, { row: Row; activities: string[] }>();
    for (const row of rows.filter((entry) => entry.key === key)) {
      const cells = ROUTER_MODES.map((mode) => {
        const d = row.decisions[mode];
        return `${pair(d)}${lever(d)}`;
      });
      const reasons = [
        ...new Set(ROUTER_MODES.map((mode) => reason(row.decisions[mode]))),
      ].join(', ');
      const id = [row.modifier, row.outcome, ...cells, reasons].join('|');
      const group = groups.get(id);
      if (group) group.activities.push(row.activity);
      else groups.set(id, { row, activities: [row.activity] });
    }
    for (const { row, activities } of groups.values()) {
      const cells = ROUTER_MODES.map((mode) => {
        const d = row.decisions[mode];
        return `${pair(d)}${lever(d)}`;
      });
      const reasons = [
        ...new Set(ROUTER_MODES.map((mode) => reason(row.decisions[mode]))),
      ].join(', ');
      lines.push(
        `| ${row.modifier} | ${row.outcome} | ${activities.join(', ')} | ${cells.join(' | ')} | ${reasons} |`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
};

describe('golden routing decision matrix', () => {
  it('loads the reference configuration without warnings', () => {
    expect(normalizeConfig(reference).warnings).toEqual([]);
  });

  it('matches the reviewed decision table', async () => {
    await expect(markdown()).toMatchFileSnapshot('../docs/decision-matrix.md');
  });

  it('keeps Shadow on Table and predicts Auto on the same eligible inputs', () => {
    for (const { decisions } of rows)
      for (const mode of ROUTER_MODES) {
        const { input, result } = required(decisions[mode].engine);
        const shadow = selectEngineRoute({ ...input, engine: 'shadow' });
        const auto = selectEngineRoute({ ...input, engine: 'auto' });
        expect(result.engine).toBe('table');
        expect(shadow.servedId).toBe(result.servedId);
        expect(required(shadow.shadow).servedId).toBe(auto.servedId);
      }
  });

  it('keeps micro identical in every mode', () => {
    const micro = rows.filter((row) => row.decisions.balanced.tier === 'micro');
    expect(micro.length).toBeGreaterThan(0);
    for (const { decisions } of micro)
      for (const mode of ROUTER_MODES)
        expect(pair(decisions[mode])).toBe(pair(decisions.balanced));
  });

  it('keeps balanced equal to routing without a mode', () => {
    for (const row of rows)
      expect(row.decisions.balanced.modeLever ?? 'none').toBe('none');
    for (const key of Object.keys(PROFILES) as ProfileKey[])
      for (const modifier of MODIFIERS) {
        const { config, profile } = configFor(key, 'medium', modifier);
        const pinned = modifier === 'pin-medium' ? 'medium' : undefined;
        const build = (mode?: RouterMode) =>
          buildRouteMatrix(
            profile,
            findModel,
            false,
            1_000,
            thinkingOverridesFor(modifier),
            config.activityRouting !== 'off',
            pinned,
            mode ? { mode, budgetExceeded: modifier === 'budget' } : undefined,
          ).plans.map(({ tier, cell, attempts }) => ({ tier, cell, attempts }));
        expect(build('balanced')).toEqual(build());
      }
  });

  it('keeps cost no dearer and quality no cheaper except the built-in Astra-to-Sol preference', () => {
    for (const { decisions } of rows) {
      expect(atMost(decisions.cost, decisions.balanced)).toBe(true);
      if (!atMost(decisions.balanced, decisions.quality)) {
        expect(decisions.balanced.targetModelId).toBe('gpt-6.3-astra');
        expect(decisions.quality.targetModelId).toBe('gpt-6.2-sol');
      }
    }
  });

  it('never routes cost below low or turns thinking off above micro', () => {
    for (const { decisions } of rows.filter(
      (row) => row.decisions.balanced.tier !== 'micro',
    )) {
      expect(decisions.cost.tier).not.toBe('micro');
      expect(decisions.cost.modeSourceTier).not.toBe('micro');
      expect(['off', 'minimal']).not.toContain(decisions.cost.thinking);
    }
  });

  it('lets a pin bypass the mode', () => {
    for (const { decisions } of rows.filter(
      (row) => row.modifier === 'pin-medium',
    ))
      for (const mode of ROUTER_MODES) {
        expect(pair(decisions[mode])).toBe(pair(decisions.balanced));
        expect(decisions[mode].modeLever).toBeUndefined();
      }
  });

  it('changes the expected number of cells per mode', () => {
    const differing = Object.fromEntries(
      (Object.keys(PROFILES) as ProfileKey[]).map((key) => {
        const own = rows.filter((row) => row.key === key);
        const count = (mode: RouterMode) =>
          own.filter(
            (row) => pair(row.decisions[mode]) !== pair(row.decisions.balanced),
          ).length;
        return [
          key,
          { cells: own.length, cost: count('cost'), quality: count('quality') },
        ];
      }),
    );
    expect(differing).toEqual({
      'reference/personal': { cells: 245, cost: 137, quality: 136 },
      'reference/work': { cells: 245, cost: 147, quality: 147 },
      'reference/openai': { cells: 245, cost: 43, quality: 124 },
      'user/claude': { cells: 245, cost: 138, quality: 136 },
      'user/openai': { cells: 245, cost: 133, quality: 124 },
    });
  });
});

describe('starting from the balanced medium model', () => {
  // The router can take over a tool loop from a native model, or resume with a
  // restored decision. The prior model must not map onto a transformed cell
  // that costs more than balanced in cost mode, or less in quality mode.
  it.each(Object.keys(PROFILES) as ProfileKey[])(
    'keeps cost <= balanced <= quality for %s',
    async (key) => {
      const medium = await decide(
        key,
        'medium',
        'explore',
        'balanced',
        'plain',
      );
      const takeover: Context['messages'] = [
        { role: 'user', content: 'Continue the task.', timestamp: 1 },
        message({
          provider: medium.targetProvider,
          model: medium.targetModelId,
          stopReason: 'toolUse',
          content: [
            { type: 'toolCall', id: 'n1', name: 'bash', arguments: {} },
          ],
        }),
        {
          role: 'toolResult',
          toolCallId: 'n1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          timestamp: 2,
        },
      ];
      const newTask: Context['messages'] = [
        { role: 'user', content: 'Start the next task.', timestamp: 3 },
      ];
      for (const messages of [takeover, newTask])
        for (const lastDecision of [undefined, medium])
          for (const outcome of ['uncertain', 'none'] as const) {
            const route = (mode: RouterMode) =>
              decide(key, outcome, 'explore', mode, 'plain', {
                messages,
                lastDecision,
              });
            const [cost, balanced, quality] = await Promise.all(
              ROUTER_MODES.map(route),
            );
            expect(
              atMost(required(cost), required(balanced)),
              JSON.stringify({
                key,
                outcome,
                takeover: messages === takeover,
                restored: !!lastDecision,
                cost,
                balanced,
              }),
            ).toBe(true);
            expect(atMost(required(balanced), required(quality))).toBe(true);
          }
    },
  );
});
