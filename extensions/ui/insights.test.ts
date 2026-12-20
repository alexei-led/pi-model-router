import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { normalizeConfig } from '../config';
import type { HorizonPrice } from '../economics/horizon';
import type { EngineSnapshot } from '../engine/snapshot';
import { createProviderHolds } from '../provider-failover';
import { model, required } from '../test/fixtures';
import type { RouterUIRuntimeState, RoutingDecision } from '../types';
import { diagnosticLines, runtimeView } from './diagnostics';
import { movementLines, settingsLines } from './insights';
import {
  activityRouteLines,
  classifierLines,
  genericRouteLines,
  recentDecisions,
  routeReason,
  shortReason,
  usageSummary,
} from './presentation';
import { createRouterUIRuntime } from './runtime';

const decision = (id: string, previous: string): RoutingDecision => ({
  profile: 'work',
  tier: 'medium',
  thinking: 'high',
  timestamp: 1,
  targetProvider: 'test',
  targetLabel: `test/${id}`,
  targetModelId: id,
  reasonCode: 'classifier',
  generation: {
    transition: 'model-switch',
    attempts: 1,
    inputTokens: 15,
    outputTokens: 9,
    cacheReadTokens: 75,
    cacheWriteTokens: 10,
    contextTruncated: false,
    reportedCostUsd: 0.2,
    billing: 'plan',
    shadow: {
      previousModel: `test/${previous}`,
      stayAllReadUsd: 1,
      stayAllNewUsd: 2,
      switchAllReadUsd: 0.5,
      switchAllNewUsd: 1,
    },
  },
  observation: {
    engine: 'shadow',
    reason: 'table',
    selectedTier: 'medium',
    selectionMatched: true,
    shadowReason: 'votes',
    shadowTier: 'low',
    shadowAgrees: false,
    horizonDeltaUsd: -0.1,
    lossCause: 'expired',
    lossTokens: 25,
    lossUsd: 0.1,
    writePremiumUsd: 0.08,
  },
  classification: {
    requestId: '00000000-0000-4000-8000-000000000001',
    outcome: 'selected',
    latencyMs: 23,
  },
});

const stateFor = (history: RoutingDecision[] = []): RouterUIRuntimeState => {
  const { config, warnings } = normalizeConfig({
    advisor: {
      model: 'classifier/exact',
      enabled: true,
      context: { toolResults: 'none', previousTurns: 0 },
    },
    models: {
      alt: {
        model: 'test/alt',
        cache: { mode: 'explicit' },
        billing: 'plan',
        effortCacheSharing: 'shared',
        requiresOwnHistory: true,
        autoUse: { quality: 'recovery-only' },
        capability: { high: { code: 0, default: 3 } },
        quotaGroup: 'PRIVATE',
      },
    },
    profiles: {
      work: {
        activityPreset: 'off',
        engine: 'shadow',
        mode: 'quality',
        coldCreditCapUsd: 0.3,
        switchPolicy: { horizonRequests: 7, minDwellRequests: 11 },
        advisor: { models: ['classifier/exact'] },
        medium: { model: 'test/medium', thinking: 'low' },
        activities: {
          code: {
            medium: {
              model: 'test/base',
              modeRoutes: { quality: { model: 'test/alt', thinking: 'high' } },
            },
          },
        },
      },
    },
  });
  expect(warnings).toEqual([]);
  return {
    currentConfig: config,
    selectedProfile: 'work',
    routerEnabled: true,
    pinnedTierByProfile: {},
    thinkingByProfile: {},
    debugHistory: history,
    debugEnabled: true,
    lastDecision: history.at(-1),
    activeHolds: [
      {
        scope: 'PRIVATE',
        kind: 'billing',
        until: Infinity,
        streak: 1,
        resetKnown: false,
      },
    ],
    currentModelRegistry: {
      find: (provider, id) => model(id, { provider }),
      getModelsOfType: ((type: string) =>
        type === 'classifier'
          ? [
              {
                type,
                provider: 'classifier',
                id: 'exact',
                input: ['text'],
                name: 'test',
              },
            ]
          : []) as unknown as ExtensionContext['modelRegistry']['getModelsOfType'],
    },
  };
};
const snapshot = (state: RouterUIRuntimeState) =>
  createRouterUIRuntime(state, () => undefined).adapters.getSnapshot();

describe('runtime insights', () => {
  it('reports metadata for the mode-selected pair and exact activity, including zero and absent declarations', () => {
    const state = stateFor();
    const view = snapshot(state);
    const generic = genericRouteLines(view).join('\n');
    expect(generic).toContain('rated 1/2 · declared cache 1/2 · billing 1/2');
    expect(generic).toContain('medium configured: test/medium · low');
    expect(generic).toContain('unrated · billing unknown · cache unknown');
    const activity = activityRouteLines(view).join('\n');
    expect(activity).toContain('configured test/base');
    expect(activity).toContain('test/alt · effort high');
    expect(activity).toContain(
      '0/3 · declaration · code · user-declared · billing plan · cache explicit · effort sharing shared · Auto recovery-only · own history required',
    );
    expect(activity).not.toContain('PRIVATE');
    expect(
      genericRouteLines(
        snapshot({ ...state, currentModelRegistry: undefined }),
      ).join('\n'),
    ).toContain('unknown (no registry)');
  });

  it('names only model-specific holds in Settings, including a separate model reset on a shared hold', () => {
    const state = stateFor();
    const holds = createProviderHolds(() => 1000);
    holds.record(state.currentConfig, 'alt', {
      kind: 'quota',
      shared: true,
      modelRetryAt: 2000,
    });
    const view = snapshot({ ...state, activeHolds: holds.activeHolds() });
    const text = settingsLines(view).join('\n');
    expect(text).toContain('Shared quota · quota · reset unknown');
    expect(text).toContain('test/alt · quota · plan limit until');
    expect(JSON.stringify(view.runtime)).not.toContain('PRIVATE');
    expect(text).not.toContain('PRIVATE');
  });

  it('uses the active source and effective policy, without revealing quota membership', () => {
    const state = stateFor();
    const text = settingsLines(snapshot(state)).join('\n');
    expect(text).toContain('Engine: shadow (profile)');
    expect(text).toContain('horizon 7 (profile)');
    expect(text).toContain(
      'Stability Auto comparison only · up/down votes 1/3 · down mass 95% · minimum dwell 11 requests',
    );
    expect(text).toContain('cold credits cap $0.3000');
    expect(text).toContain('billing blocked');
    expect(text).not.toContain('PRIVATE');
    state.engineOverride = 'auto';
    state.currentConfig.sessionPolicy = { stability: false };
    expect(settingsLines(snapshot(state)).join('\n')).toContain(
      'Stability off',
    );
  });

  it('separates cancelled, duplicated and unidentifiable calls and shows next-step reversal coverage', () => {
    const first = decision('b', 'a');
    const second = decision('a', 'b');
    second.reasonCode = 'pinned';
    const view = snapshot(
      stateFor([
        first,
        { ...first, reviewOnly: true },
        second,
        {
          ...first,
          reviewOnly: true,
          classification: {
            outcome: 'deadline',
            latencyMs: 1200,
            requestId: '00000000-0000-4000-8000-000000000002',
          },
        },
        {
          ...first,
          reviewOnly: true,
          classification: {
            outcome: 'cancelled',
            latencyMs: 9999,
            requestId: '00000000-0000-4000-8000-000000000003',
          },
        },
        {
          ...first,
          reviewOnly: true,
          classification: { outcome: 'selected', latencyMs: 100 },
        },
      ]),
    );
    const classifier = classifierLines(view, view.controls.advisor).join('\n');
    expect(classifier).toContain(
      'Eligible to ask · Pi checks credentials at request time',
    );
    expect(classifier).toContain('Secret masking can miss sensitive text');
    expect(classifier).toContain('tool results none');
    expect(classifier).toContain(
      'Unique operations 3 · non-cancelled n=2 · 1 without IDs excluded',
    );
    expect(classifier).toContain('Selected 1 · abstained 0 · timed out 1');
    expect(classifier).toContain('p50 612 ms · p95 1.2 s');
    expect(classifier).toContain(
      'comparable next steps n=1 · 1 reversed (1 manual)',
    );
    const usage = usageSummary(view).join('\n');
    expect(usage).toContain('plan: $0.4000 (2 known, 0 unknown)');
    expect(usage).toContain('150/200 prompt tokens read (75%)');
    expect(usage).toContain(
      'Estimated loss $0.2000 (2 known, 0 unknown) · write premium vs reads $0.1600 (2 known, 0 unknown) (may overlap)',
    );
    expect(usage).toContain('expired: 50 tokens');
    expect(usage).toContain(
      'Shadow vs Table after gates · n=2 of 2 · 0 agreed · 2 held',
    );
  });

  it('does not turn absent observations or unpriced tiers into free calls', () => {
    const view = snapshot(stateFor());
    expect(usageSummary(view).join('\n')).toContain('Estimated loss unknown');
    expect(classifierLines(view, undefined).join('\n')).toContain(
      'Latency n=0 · p50 unknown · p95 unknown',
    );
    const unknown = decision('b', 'a');
    required(unknown.generation).reportedCostUsd = undefined;
    const usage = usageSummary(snapshot(stateFor([unknown]))).join('\n');
    expect(usage).toContain('1 reply unknown · 1 unpriced');
    expect(usage).toContain('plan: unknown (0 known, 1 unknown)');
  });

  it('groups only marked continuations, skipping reviews and breaking on unknown generations', () => {
    const first = decision('a', 'b');
    const last = decision('b', 'a');
    const view = snapshot(
      stateFor([
        first,
        { ...first, reviewOnly: true },
        { ...first, reuse: 'continuation' },
        { ...last, adviceSource: 'review' },
        last,
        { ...last, generation: undefined },
        { ...first, reuse: 'same-turn' },
      ]),
    );
    const rows = recentDecisions(view.history);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toContain('1 request');
    expect(rows[1]).toContain('unknown');
    expect(rows[2]).toContain('1 request');
    expect(rows[3]).toContain('3 requests · ▂▄▆ A · high → ▂▄▆ B · high');
    const gap = snapshot(
      stateFor([
        first,
        { ...last, profile: 'other' },
        { ...last, reuse: 'continuation' },
        { ...first, isGenerationFailed: true },
        { ...last, reuse: 'same-turn' },
      ]),
    );
    expect(recentDecisions(gap.history)).toHaveLength(4);
    expect(recentDecisions(gap.history)[1]).toContain('failed');
  });
});

const price: HorizonPrice = {
  mode: 'explicit',
  billing: 'credits',
  outputTokens: 10,
  readTokens: 0,
  firstUsd: 0.3,
  laterUsd: 0.1,
  coldUsd: 0.3,
  writePremiumUsd: 0.2,
  laterWritePremiumUsd: 0,
  lowerUsd: 0.7,
  upperUsd: 0.7,
};
const engineSnapshot = (): EngineSnapshot => ({
  input: {
    mode: 'balanced',
    scope: 'PRIVATE',
    tableId: 'a',
    incumbentId: 'a',
    dwellRequests: 2,
    continuing: true,
    advice: { tier: 'low', sequence: 3 },
    candidates: [
      { id: 'a', primaryId: 'PRIVATE-a', tier: 'medium' },
      {
        id: 'b',
        primaryId: 'PRIVATE-b',
        tier: 'low',
        billing: 'credits',
        horizonUpperUsd: 0.7,
      },
      { id: 'c', primaryId: 'PRIVATE-c', tier: 'medium', cell: 'docs' },
      { id: 'd', primaryId: 'PRIVATE-d', tier: 'high', quotaHeld: true },
    ],
  },
  result: {
    engine: 'shadow',
    proposedId: 'b',
    servedId: 'a',
    reason: 'votes',
    votes: {
      scope: 'PRIVATE',
      sequence: 3,
      table: { incumbentId: 'a', targetId: 'b', direction: 'down', count: 1 },
    },
    shadow: { proposedId: 'b', servedId: 'a', reason: 'dwell' },
  },
  routes: [
    { id: 'a', pair: { tier: 'medium', model: 'test/a', thinking: 'high' } },
    {
      id: 'b',
      pair: { tier: 'low', model: 'test/b', thinking: 'low' },
      price,
      comparison: {
        move: price,
        stay: { ...price, firstUsd: 0.2, laterUsd: 0.2, upperUsd: 1 },
        firstDeltaUsd: 0.1,
        laterDeltaUsd: -0.1,
        horizonDeltaUsd: -0.3,
        paybackRequests: 1,
        returnPenaltyUsd: 0.2,
        adjustedDeltaUsd: -0.1,
        appliedSwitchUsd: 0.7,
      },
    },
    { id: 'c', pair: { tier: 'medium', model: 'test/c', thinking: 'high' } },
    { id: 'd', pair: { tier: 'high', model: 'test/d', thinking: 'high' } },
  ],
});

it('distinguishes a held target from both the selected cell and a fallback, including payback and shadow gates', () => {
  const engine = engineSnapshot();
  const state = stateFor([{ ...decision('backup', 'a'), engine }]);
  const view = snapshot(state);
  expect(view.actual?.model).toBe('backup');
  expect(routeReason(view)).toContain('Incumbent retained · votes');
  expect(shortReason(view)).toContain('held: votes');
  const text = movementLines(required(view.runtime)).join('\n');
  expect(text).toContain('held: votes · down 1 vote');
  expect(text).toContain('Target: low · test/b · low');
  expect(text).toContain('Selected after gates: medium · test/a · high');
  expect(text).toContain('Dwell: 2 successful requests');
  expect(text).toContain(
    'catalog Δ first +$0.1000 · later −$0.1000 · horizon −$0.3000',
  );
  expect(text).toContain(
    'Payback: 1 additional request · write premium vs reads $0.2000',
  );
  expect(text).toContain('Return risk (shadow): $0.2000');
  expect(text).toContain('Shadow Auto · held: dwell');
  expect(text).toContain('Would select after gates: medium · test/a');
  const candidates = diagnosticLines('candidates', runtimeView(state), []).join(
    '\n',
  );
  expect(candidates).toContain('credits · $0.7000 · proposed');
  expect(candidates).toContain('outside Auto activity');
  expect(candidates).toContain('quota-held');
  expect(text + candidates).not.toContain('PRIVATE');
  const proposal = required(engine.routes[1]);
  required(proposal.comparison).paybackRequests = undefined;
  expect(movementLines(runtimeView(state)).join('\n')).toContain(
    'no finite payback',
  );
  proposal.comparison = undefined;
  expect(movementLines(runtimeView(state)).join('\n')).toContain(
    'payback unknown',
  );
});

it('labels a fallback stay with its actual cell and cost without presenting it as a competitor', () => {
  const engine = engineSnapshot();
  engine.input.advice = { tier: 'medium', activity: 'docs', sequence: 3 };
  engine.input.incumbentId = 'stay';
  engine.input.fallbackIncumbent = {
    id: 'stay',
    primaryId: 'PRIVATE-stay',
    tier: 'medium',
    cell: 'docs',
    billing: 'credits',
    horizonUpperUsd: 0.45,
  };
  engine.result.servedId = 'stay';
  engine.routes = [
    ...engine.routes,
    {
      id: 'stay',
      pair: { tier: 'medium', model: 'test/backup', thinking: 'low' },
    },
  ];
  const view = runtimeView(stateFor([{ ...decision('backup', 'a'), engine }]));
  const row = diagnosticLines('candidates', view, []).find((line) =>
    line.includes('test/backup'),
  );
  expect(row).toContain('medium/docs · test/backup · low · credits · $0.4500');
  expect(row).toContain('fallback · stay only');
  expect(row).not.toContain('outside Auto activity');
  expect(row).not.toContain('PRIVATE');
});

it('shows bounded same-profile, activity, physical model and effort generation timing only', () => {
  const engine = engineSnapshot();
  Object.assign(required(engine.input.candidates[0]), {
    modelId: 'physical-a',
  });
  const sample = decision('a', 'b');
  sample.activity = 'code';
  sample.generation = {
    ...required(sample.generation),
    delegatedThinking: 'high',
    generationDurationMs: 1200,
  };
  const history = [
    sample,
    { ...sample, profile: 'other' },
    { ...sample, isGenerationFailed: true },
    { ...sample, targetModelId: 'wrong' },
    {
      ...sample,
      generation: {
        ...required(sample.generation),
        delegatedThinking: 'low' as const,
      },
    },
    {
      ...sample,
      generation: {
        ...required(sample.generation),
        generationDurationMs: 3200,
      },
    },
  ];
  const state = { ...stateFor(history), lastDecision: { ...sample, engine } };
  const lines = diagnosticLines('candidates', runtimeView(state), history);
  const a = required(lines.find((line) => line.includes('test/a · high')));
  expect(a).toContain('n=2; latest retained profile/activity, workloads vary');
  expect(a).toContain('generation median 2.2 s');
  expect(
    required(lines.find((line) => line.includes('test/b · low'))),
  ).toContain('generation timing unknown (n=0; physical identity unavailable)');
});

it('withholds physical samples for an opaque current candidate and caps recent samples', () => {
  const engine = engineSnapshot();
  const sample = decision('a', 'b');
  sample.activity = 'code';
  sample.generation = {
    ...required(sample.generation),
    delegatedThinking: 'high',
    generationDurationMs: 9000,
  };
  const history = [
    sample,
    ...Array.from({ length: 20 }, () => ({
      ...sample,
      generation: {
        ...required(sample.generation),
        generationDurationMs: 1000,
      },
    })),
  ];
  const view = runtimeView({
    ...stateFor(history),
    lastDecision: { ...sample, engine },
  });
  expect(
    required(
      diagnosticLines('candidates', view, history).find((line) =>
        line.includes('test/a · high'),
      ),
    ),
  ).toContain('physical identity unavailable');
  Object.assign(required(engine.input.candidates[0]), {
    modelId: 'physical-a',
  });
  const physical = runtimeView({
    ...stateFor(history),
    lastDecision: { ...sample, engine },
  });
  const line = required(
    diagnosticLines('candidates', physical, history).find((entry) =>
      entry.includes('test/a · high'),
    ),
  );
  expect(line).toContain('n=20');
  expect(line).toContain('generation median 1 s');
});
