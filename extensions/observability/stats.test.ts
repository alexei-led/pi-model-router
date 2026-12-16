import { describe, expect, it } from 'vitest';
import { MAX_DEBUG_HISTORY } from '../constants';
import type {
  ClassifierOutcome,
  GenerationDiagnostics,
  RoutingDecision,
} from '../types';
import type { DecisionObservation } from './records';
import { aggregateDecisions } from './stats';

const observation: DecisionObservation = {
  engine: 'auto',
  reason: 'ranked',
  selectedTier: 'medium',
  selectionMatched: true,
  selectedBilling: 'credits',
};
const decision = (
  id: string,
  generation: Partial<GenerationDiagnostics> = {},
  extra: Partial<RoutingDecision> = {},
): RoutingDecision => ({
  profile: 'p',
  targetProvider: 'test',
  targetModelId: id,
  targetLabel: `test/${id}`,
  tier: 'medium',
  thinking: 'low',
  reasonCode: 'classifier',
  timestamp: 1,
  generation: {
    attempts: 1,
    transition: 'same-model',
    contextTruncated: false,
    inputTokens: 15,
    outputTokens: 5,
    cacheReadTokens: 75,
    cacheWriteTokens: 10,
    ...generation,
  },
  observation,
  ...extra,
});
const switched = (
  from: string,
  to: string,
  horizonDeltaUsd?: number,
): RoutingDecision =>
  decision(
    to,
    {
      transition: 'model-switch',
      shadow: {
        previousModel: `test/${from}`,
        stayAllReadUsd: 1,
        stayAllNewUsd: 2,
        switchAllReadUsd: 0.1,
        switchAllNewUsd: 0.2,
      },
    },
    {
      observation:
        horizonDeltaUsd === undefined
          ? observation
          : { ...observation, horizonDeltaUsd },
    },
  );

const review = (
  id: number,
  outcome: ClassifierOutcome,
  latencyMs: number,
  costUsd?: number,
) =>
  decision(
    'unused',
    { reportedCostUsd: 100 },
    {
      reviewOnly: true,
      classification: {
        requestId: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
        outcome,
        latencyMs,
        costUsd,
      },
    },
  );

describe('stats.ts retained active-branch decisions', () => {
  it('distinguishes zero, incomplete and unavailable costs without assigning multi-attempt totals or substitutions to one model', () => {
    const history = [
      decision(
        'a',
        { reportedCostUsd: 0, transition: 'initial', quotaHeld: false },
        { activity: 'code' },
      ),
      decision(
        'a',
        { reportedCostUsd: 0.25, quotaHeld: true },
        { activity: 'code' },
      ),
      decision(
        'b',
        { reportedCostUsd: 1, billing: 'plan' },
        { activity: 'ops' },
      ),
      decision('c', {}, { observation: undefined, routeCell: 'docs' }),
      decision(
        'd',
        { attempts: 2, reportedCostUsd: 2, billing: 'plan' },
        { isFallback: true, activity: 'code' },
      ),
      decision('e', { reportedCostUsd: 4, modelMismatch: true }),
      decision('f', {}, { generation: undefined, isGenerationFailed: true }),
      review(1, 'selected', 1, 5),
    ];
    const original = structuredClone(history);
    const stats = aggregateDecisions(history);
    expect(history).toEqual(original);
    expect(stats).toMatchObject({
      decisions: 7,
      reviews: 1,
      generation: {
        cost: { known: 5, unknown: 2, usd: 7.25 },
        failed: 1,
        mismatches: 1,
        multipleAttempts: 1,
        byBilling: [
          { key: 'credits', known: 2, unknown: 0, usd: 0.25 },
          { key: 'plan', known: 1, unknown: 0, usd: 1 },
          { key: 'unknown', known: 2, unknown: 2, usd: 6 },
        ],
        byModel: [
          { key: 'test/a', known: 2, unknown: 0, usd: 0.25 },
          { key: 'test/b', known: 1, unknown: 0, usd: 1 },
          { key: 'test/c', known: 0, unknown: 1, usd: undefined },
          { key: 'unknown', known: 2, unknown: 1, usd: 6 },
        ],
        byActivity: [
          { key: 'code', known: 3, unknown: 0, usd: 2.25 },
          { key: 'ops', known: 1, unknown: 0, usd: 1 },
          { key: 'unknown', known: 1, unknown: 2, usd: 4 },
        ],
      },
      quota: { observed: 2, held: 1 },
    });
    expect(aggregateDecisions([])).toMatchObject({
      decisions: 0,
      generation: { cost: { known: 0, unknown: 0, usd: undefined } },
      classifier: { operations: 0, p50Ms: undefined, p95Ms: undefined },
      cache: { readShare: undefined },
      quota: { observed: 0, held: 0 },
    });
  });

  it('weights cache reads by measured prompt volume; loss estimates and write premium overlap and have separate coverage', () => {
    const loss = {
      ...observation,
      lossTokens: 20,
      lossCause: 'model-switch' as const,
    };
    const stats = aggregateDecisions([
      decision(
        'a',
        {},
        { observation: { ...loss, lossUsd: 0.2, writePremiumUsd: 0.15 } },
      ),
      decision(
        'b',
        { inputTokens: 70, cacheReadTokens: 20 },
        { observation: { ...loss, writePremiumUsd: 0 } },
      ),
      decision(
        'b',
        { inputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
        { observation: { ...loss, lossCause: 'unknown', lossUsd: 0 } },
      ),
      decision(
        'b',
        { cacheReadTokens: NaN, reportedCostUsd: Infinity },
        { observation: undefined },
      ),
      review(1, 'deadline', 5000),
    ]);
    expect(stats.cache).toEqual({
      samples: 3,
      promptTokens: 250,
      readTokens: 95,
      writeTokens: 20,
      readShare: 95 / 250,
      writePremium: { known: 2, unknown: 2, usd: 0.15 },
      loss: { known: 2, unknown: 2, usd: 0.2 },
      byCause: [
        { cause: 'model-switch', tokens: 40, known: 1, unknown: 1, usd: 0.2 },
        { cause: 'unknown', tokens: 20, known: 1, unknown: 0, usd: 0 },
      ],
    });
    expect(stats.generation.cost).toEqual({
      known: 0,
      unknown: 4,
      usd: undefined,
    });
  });

  it('dedupes reviews and reuses by local operation ID; excludes unkeyed observations and cancellations from outcome and latency samples', () => {
    const first = review(1, 'selected', 50, 0.25);
    const stats = aggregateDecisions([
      first,
      { ...first, reviewOnly: false, reuse: 'continuation' },
      { ...first, reviewOnly: false, reuse: 'shared' },
      review(2, 'deadline', 500),
      review(3, 'cancelled', 2000),
      review(4, 'uncertain', 10, 0),
      review(5, 'network-error', 100),
      decision(
        'a',
        {},
        { classification: { outcome: 'unavailable', latencyMs: 0 } },
      ),
      decision(
        'a',
        {},
        {
          classification: {
            requestId: 'private',
            outcome: 'selected',
            latencyMs: 5,
          },
        },
      ),
    ]);
    expect(stats.classifier).toEqual({
      operations: 5,
      nonCancelled: 4,
      duplicates: 2,
      withoutId: 2,
      selected: 1,
      timeouts: 1,
      uncertain: 1,
      latencySamples: 4,
      p50Ms: 75,
      p95Ms: 500,
      cost: { known: 2, unknown: 3, usd: 0.25 },
    });
    const samples = Array.from({ length: 20 }, (_, i) =>
      review(i, 'selected', 20 - i),
    );
    expect(aggregateDecisions(samples).classifier).toMatchObject({
      p50Ms: 10.5,
      p95Ms: 19,
    });
  });

  it('compares only rated post-gate Shadow pairs and does not pad agreement with bypasses, failed requests or missing alternatives', () => {
    const shadow = (patch: Partial<DecisionObservation>) =>
      decision(
        'a',
        {},
        {
          observation: {
            ...observation,
            engine: 'shadow',
            reason: 'table',
            shadowReason: 'ranked',
            shadowTier: 'low',
            shadowAgrees: false,
            ...patch,
          },
        },
      );
    const stats = aggregateDecisions([
      shadow({}),
      shadow({ shadowReason: 'mass', shadowAgrees: true }),
      shadow({ reason: 'bypass', bypass: 'reuse' }),
      shadow({ reason: 'stale' }),
      shadow({ shadowReason: 'unrated-table' }),
      shadow({ shadowReason: 'unrated-incumbent' }),
      shadow({ shadowReason: 'excluded' }),
      shadow({ selectionMatched: false }),
      { ...shadow({}), isGenerationFailed: true },
      decision('a'),
    ]);
    expect(stats.shadow).toEqual({
      decisions: 9,
      bypassed: 2,
      unrated: 2,
      unavailable: 3,
      compared: 2,
      agreed: 1,
      held: 1,
    });
  });

  it('counts only evidenced cheaper model switches with adjacent comparable follow-up; manual returns are a subset', () => {
    const cheaper = switched('a', 'b', -1);
    const returned = switched('b', 'a', 1);
    const held = decision(
      'b',
      { effortOverride: false },
      {
        observation: { ...observation, reason: 'dwell' },
        switchCost: {
          reason: 'cost-held',
          horizonRequests: 5,
          confidenceOverride: false,
        },
      },
    );
    const stats = aggregateDecisions([
      cheaper,
      review(1, 'selected', 5),
      { ...returned, reasonCode: 'pinned' },
      cheaper,
      { ...returned, reasonCode: 'escalation', escalatedFrom: 'low' },
      cheaper,
      held,
      cheaper,
      decision(
        'b',
        { effortOverride: true },
        { promptControl: { keyword: 'highthink', outcome: 'applied' } },
      ),
      cheaper,
      { ...returned, profile: 'other' },
      cheaper,
      switched('unrelated', 'a'),
      cheaper,
      { ...returned, isGenerationFailed: true },
      cheaper,
    ]);
    expect(stats.cheaper).toEqual({
      pricedSwitches: 11,
      cheaper: 8,
      followed: 4,
      reversed: 2,
      manualReturns: 1,
      escalated: 1,
    });
    expect(stats.overrides).toEqual({
      manual: 2,
      pinned: 1,
      prompt: 1,
      effort: 1,
      effortObserved: 2,
    });
    expect(stats.switches).toEqual({
      transitions: 14,
      modelSwitches: 12,
      held: 1,
    });
    const noEvidence = aggregateDecisions([
      switched('a', 'b'),
      decision('a', {}, { mode: 'cost', modeLever: 'model', tier: 'low' }),
      { ...cheaper, generation: undefined },
    ]);
    expect(noEvidence.cheaper.pricedSwitches).toBe(0);
  });

  it('applies the retained limit before excluding review-only observations', () => {
    const stats = aggregateDecisions([
      decision('old', { reportedCostUsd: 1 }),
      ...Array.from({ length: MAX_DEBUG_HISTORY - 1 }, () =>
        decision('new', { reportedCostUsd: 0 }),
      ),
      review(1, 'uncertain', 5),
    ]);
    expect(stats.decisions).toBe(MAX_DEBUG_HISTORY - 1);
    expect(stats.reviews).toBe(1);
    expect(stats.generation.cost.usd).toBe(0);
  });
});
