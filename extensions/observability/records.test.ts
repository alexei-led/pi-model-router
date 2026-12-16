import { describe, expect, it } from 'vitest';
import { MAX_DEBUG_HISTORY } from '../constants';
import { type EngineInput, selectEngineRoute } from '../engine/selection';
import type { EngineSnapshot } from '../engine/snapshot';
import {
  buildPersistedState,
  isRouterPersistedState,
  snapshotDecision,
} from '../state';
import { required } from '../test/fixtures';
import {
  type GenerationDiagnostics,
  ROUTER_ACTIVITIES,
  ROUTER_TIERS,
  type RoutingDecision,
} from '../types';
import { routerReplay } from './replay';
import { aggregateDecisions } from './stats';

const usage: GenerationDiagnostics = {
  attempts: 1,
  contextTruncated: false,
  transition: 'same-model',
  inputTokens: 20,
  outputTokens: 10,
  cacheReadTokens: 70,
  cacheWriteTokens: 10,
  reportedCostUsd: 0.5,
  costSource: 'pi-usage-estimate',
  messageThinking: 'high',
  delegatedThinking: 'medium',
  quotaHeld: false,
  effortOverride: true,
};

const routed = (): RoutingDecision => {
  const input: EngineInput = {
    engine: 'shadow',
    mode: 'balanced',
    scope: 'secret-owner',
    tableId: 'secret-live',
    incumbentId: 'secret-live',
    continuing: true,
    dwellRequests: 12,
    advice: { sequence: 10, tier: 'high' },
    candidates: [
      {
        id: 'secret-live',
        primaryId: 'secret-primary',
        tier: 'medium',
        score: 2,
        billing: 'credits',
      },
      {
        id: 'secret-other',
        primaryId: 'secret-backup',
        tier: 'high',
        score: 3,
      },
    ],
  };
  const engine: EngineSnapshot = {
    input,
    result: selectEngineRoute(input),
    routes: [
      {
        id: 'secret-live',
        pair: { tier: 'medium', model: 'test/main', thinking: 'medium' },
      },
      {
        id: 'secret-other',
        pair: { tier: 'high', model: 'secret/model', thinking: 'high' },
      },
    ],
    loss: {
      cause: 'lookback',
      tokens: 15,
      lossUsd: 0.03,
      writePremiumUsd: 0.02,
    },
  };
  return {
    profile: 'p',
    targetProvider: 'test',
    targetModelId: 'main',
    targetLabel: 'test/main',
    tier: 'medium',
    thinking: 'medium',
    reasonCode: 'classifier',
    timestamp: 1,
    generation: { ...usage },
    engine,
  };
};

const persist = (decision: RoutingDecision, debugHistory = [decision]) =>
  buildPersistedState({
    routerEnabled: true,
    selectedProfile: 'p',
    pinnedTierByProfile: {},
    thinkingByProfile: {},
    debugEnabled: true,
    widgetEnabled: false,
    debugHistory,
    lastDecision: decision,
    lastNonRouterModel: undefined,
    accumulatedCost: 0,
  });

describe('records.ts branch observations', () => {
  it('retains post-gate agreement, not the proposal, estimates or votes as authority', () => {
    const decision = routed();
    const engine = required(decision.engine);
    expect(engine.result.shadow).toEqual({
      proposedId: 'secret-other',
      servedId: 'secret-live',
      reason: 'votes',
    });
    Object.assign(engine, {
      trace: 'secret-trace',
      config: { key: 'secret-key' },
    });
    Object.assign(required(engine.routes[0]), {
      cache: { condition: 'recent', raw: 'secret-prefix' },
    });
    Object.assign(required(engine.loss), { message: 'secret-provider' });
    const state = persist(decision);
    const saved = required(state.lastDecision);
    expect(saved.observation).toEqual({
      engine: 'shadow',
      reason: 'table',
      selectedTier: 'medium',
      selectionMatched: true,
      selectedBilling: 'credits',
      shadowReason: 'votes',
      shadowTier: 'medium',
      shadowAgrees: true,
      lossCause: 'lookback',
      lossTokens: 15,
      lossUsd: 0.03,
      writePremiumUsd: 0.02,
    });
    expect(saved.generation).toEqual(usage);
    expect(saved).not.toHaveProperty('engine');
    const serialized = JSON.stringify(state);
    expect(serialized).not.toMatch(
      /secret|scope|"votes":|candidates|trace|prefix|config|requestId|recent/,
    );
    const restored: unknown = JSON.parse(serialized);
    if (!isRouterPersistedState(restored))
      throw new Error('invalid round trip');
    expect(snapshotDecision(required(restored.lastDecision))).toEqual(saved);
    expect(aggregateDecisions(restored.debugHistory ?? [])).toEqual(
      aggregateDecisions([decision]),
    );
    expect(aggregateDecisions([saved]).shadow).toMatchObject({
      agreed: 1,
      compared: 1,
      held: 1,
    });
    required(engine.loss).tokens = 1;
    expect(saved.observation?.lossTokens).toBe(15);
  });

  it('projects a full 32-cell matrix and one validated fallback without persisting the extra identity', () => {
    const decision = routed();
    const stamp = required(decision.engine);
    const input = stamp.input;
    input.candidates = ROUTER_TIERS.flatMap((tier) =>
      [undefined, ...ROUTER_ACTIVITIES].map((cell) => ({
        tier,
        cell,
        id: `${tier}-${cell}`,
        primaryId: tier,
        activityEligible: cell === undefined,
      })),
    );
    input.fallbackIncumbent = {
      id: input.tableId,
      primaryId: 'secret-fallback',
      tier: 'medium',
      billing: 'plan',
      activityEligible: true,
    };
    stamp.result = selectEngineRoute(input);
    stamp.routes = [
      ...input.candidates.map(({ id, tier }) => ({
        id,
        pair: { tier, model: 'secret/model', thinking: decision.thinking },
      })),
      required(stamp.routes[0]),
    ];
    expect(stamp.routes).toHaveLength(33);
    const saved = snapshotDecision(decision);
    expect(saved.observation).toMatchObject({
      selectionMatched: true,
      selectedBilling: 'plan',
      shadowAgrees: true,
    });
    expect(JSON.stringify(saved)).not.toContain('secret');
    const recorder = routerReplay.createRecorder();
    expect(recorder.record(stamp, decision)).toBe(true);
    expect(routerReplay.compare(recorder.encode()).steps[0]).toMatchObject({
      matchesRecorded: true,
      selectedId: 'c32',
      unknown: { prices: 33, billing: 32 },
    });
    input.fallbackIncumbent.primaryId = 'medium';
    expect(snapshotDecision(decision).observation).toBeUndefined();
    expect(recorder.record(stamp, decision)).toBe(false);
    delete input.fallbackIncumbent;
    expect(snapshotDecision(decision).observation).toBeUndefined();
  });

  it('bounds saved history without dropping the last decision or rewriting earlier snapshots', () => {
    const decision = routed();
    const history = Array.from(
      { length: MAX_DEBUG_HISTORY + 3 },
      (_, timestamp) => ({ ...decision, timestamp }),
    );
    const state = persist(decision, history);
    expect(state.debugHistory).toHaveLength(MAX_DEBUG_HISTORY);
    expect(state.debugHistory?.[0]?.timestamp).toBe(3);
    expect(state.lastDecision?.timestamp).toBe(1);
    expect(history[0]?.engine).toBe(decision.engine);
    expect(isRouterPersistedState(state)).toBe(true);
  });

  it('records applied price deltas only for the matched delegated selection', () => {
    const decision = routed();
    const engine = required(decision.engine);
    engine.input.incumbentId = 'secret-other';
    required(engine.input.candidates[0]).horizonDeltaUsd = -0.13;
    engine.result.shadow = { servedId: 'secret-other', reason: 'ranked' };
    expect(snapshotDecision(decision).observation).toMatchObject({
      shadowTier: 'high',
      shadowAgrees: false,
      horizonDeltaUsd: -0.13,
    });
    const fallback = snapshotDecision({
      ...decision,
      isFallback: true,
      targetLabel: 'test/backup',
      targetModelId: 'backup',
      generation: { ...usage, billing: 'plan' },
    });
    expect(fallback.observation?.selectionMatched).toBe(false);
    expect(fallback.observation?.horizonDeltaUsd).toBeUndefined();
    expect(fallback.observation?.lossTokens).toBe(15);
    expect(aggregateDecisions([fallback]).generation.byBilling[0]?.key).toBe(
      'plan',
    );
    expect(aggregateDecisions([fallback]).shadow.unavailable).toBe(1);
    engine.result = {
      engine: 'auto',
      servedId: 'secret-live',
      reason: 'bypass',
    };
    engine.input.bypass = 'pin';
    expect(snapshotDecision(decision).observation).toMatchObject({
      engine: 'auto',
      bypass: 'pin',
    });
    expect(snapshotDecision({ ...decision, reviewOnly: true })).toMatchObject({
      generation: undefined,
      observation: undefined,
    });
  });

  it('keeps Pi usage and the delegated label on mismatches but not provider IDs, effort or cache attribution', () => {
    for (const report of [
      { modelMismatch: true },
      { reportedModel: 'secret-id' },
    ]) {
      const copy = snapshotDecision({
        ...routed(),
        generation: { ...usage, ...report },
      });
      expect(copy.targetLabel).toBe('test/main');
      expect(copy.generation).toMatchObject({
        modelMismatch: true,
        reportedCostUsd: 0.5,
        costSource: 'pi-usage-estimate',
      });
      expect(copy.generation?.delegatedThinking).toBeUndefined();
      expect(copy.generation?.messageThinking).toBeUndefined();
      expect(copy.observation?.lossCause).toBeUndefined();
      expect(JSON.stringify(copy)).not.toContain('secret');
      expect(snapshotDecision(copy)).toEqual(copy);
    }
    const matched = snapshotDecision({
      ...routed(),
      generation: { ...usage, reportedModel: 'main' },
    });
    expect(matched.generation).toEqual(usage);
    expect(
      snapshotDecision({
        ...routed(),
        generation: { ...usage, contextTruncated: true },
      }).observation?.lossUsd,
    ).toBeUndefined();
    expect(
      snapshotDecision({ ...routed(), isGenerationFailed: true }).observation
        ?.lossUsd,
    ).toBeUndefined();
  });

  it('rejects hostile stored keys, enums and numeric ranges in history and last decision while accepting old states', () => {
    const saved = snapshotDecision(routed());
    const root = { enabled: true, selectedProfile: 'p', timestamp: 1 };
    const invalid = (extra: unknown) => {
      const entry = Object.assign({}, saved, extra);
      expect(isRouterPersistedState({ ...root, debugHistory: [entry] })).toBe(
        false,
      );
      expect(isRouterPersistedState({ ...root, lastDecision: entry })).toBe(
        false,
      );
    };
    invalid({ engine: routed().engine });
    for (const patch of [
      { engine: 'secret' },
      { reason: 'secret' },
      { selectedTier: 'secret' },
      { selectedTier: 'low' },
      { selectedBilling: 'secret' },
      { bypass: 'secret' },
      { selectionMatched: 1 },
      { shadowTier: 'secret' },
      { shadowReason: 'secret' },
      { shadowAgrees: 1 },
      { lossTokens: 31 },
      { lossTokens: -1 },
      { lossTokens: 1.5 },
      { lossCause: 'secret' },
      { lossUsd: -1 },
      { lossUsd: Infinity },
      { writePremiumUsd: NaN },
      { horizonDeltaUsd: Number.MAX_VALUE },
      { votes: 1 },
      { input: {} },
      { toString: 'secret' },
    ]) {
      const observation = { ...saved.observation, ...patch };
      invalid({ observation });
      expect(
        JSON.stringify(
          snapshotDecision(Object.assign({}, saved, { observation })),
        ),
      ).not.toContain('secret');
    }
    for (const patch of [
      { billing: 'secret' },
      { inputTokens: { toString: null } },
      { cacheWriteTokens: -1 },
      { reportedModel: 'secret' },
      { modelMismatch: 'secret' },
      { quotaHeld: 1 },
      { effortOverride: 'secret' },
    ])
      invalid({ generation: { ...usage, ...patch } });
    const legacy = { ...saved, observation: undefined, generation: undefined };
    expect(isRouterPersistedState({ ...root, lastDecision: legacy })).toBe(
      true,
    );
    expect(snapshotDecision(legacy).observation).toBeUndefined();
  });

  it('drops malformed runtime observations and never uses a stale stored projection as a fallback', () => {
    const decision = routed();
    const engine = required(decision.engine);
    const saved = snapshotDecision(decision);
    for (const patch of [
      { input: null },
      { result: { ...engine.result, reason: 'secret' } },
      {
        routes: Array.from(
          { length: MAX_DEBUG_HISTORY },
          () => engine.routes[0],
        ),
      },
      { routes: [] },
      { result: { servedId: '' } },
    ]) {
      const bad = Object.assign({}, saved, {
        engine: Object.assign({}, engine, patch),
      });
      expect(snapshotDecision(bad).observation).toBeUndefined();
    }
    Object.assign(required(engine.loss), {
      lossUsd: Infinity,
      writePremiumUsd: -1,
    });
    required(engine.input.candidates[0]).horizonDeltaUsd = NaN;
    engine.input.incumbentId = 'secret-other';
    const copy = snapshotDecision(decision);
    expect(copy.observation).not.toHaveProperty('lossUsd');
    expect(copy.observation).not.toHaveProperty('writePremiumUsd');
    expect(copy.observation).not.toHaveProperty('horizonDeltaUsd');
    expect(
      snapshotDecision({
        ...decision,
        generation: { ...usage, inputTokens: Number.MAX_SAFE_INTEGER },
      }).generation,
    ).toBeUndefined();
  });
});
