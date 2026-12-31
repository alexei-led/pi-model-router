import type { CacheRetention, Context } from '@earendil-works/pi-ai';
import { convertToLlm, SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import defaults from '../model-router.example.json';
import { normalizeConfig } from './config';
import { selectEngineRoute } from './engine/selection';
import { routerReplay } from './observability/replay';
import { aggregateDecisions } from './observability/stats';
import { createRequestEconomics } from './provider-economics';
import { bindEngine } from './provider-engine';
import { createProviderLearning } from './provider-learning';
import { buildRouteMatrix, decisionForPair } from './routing';
import { snapshotDecision } from './state';
import {
  consume,
  events,
  failure,
  message,
  model,
  required,
} from './test/fixtures';
import {
  classifierResponse,
  enableAdvisors,
  setup,
  userContext,
} from './test/provider-harness';
import { runtimeCosts } from './test/runtime-catalog';
import type { RouterActivity, RoutingDecision, RoutingEngine } from './types';

const fixture = (
  engine: RoutingEngine = 'auto',
  activities: Partial<Record<RouterActivity, unknown>> = {},
) => {
  const s = setup();
  const native = { owner: 'native-owner', branch: ['root'] };
  Object.assign(required(s.state.lastExtensionContext).sessionManager, {
    getSessionId: () => native.owner,
    getBranch: () => native.branch.map((id) => ({ type: 'message', id })),
  });
  s.models.push(model('deep'), model('docs'));
  for (const target of s.models) {
    const rate = target.id === 'deep' ? 10 : target.id === 'primary' ? 4 : 1;
    target.cost = {
      input: rate,
      output: rate * 2,
      cacheRead: rate / 10,
      cacheWrite: rate * 1.25,
    };
    target.promptCache = { short: 10, long: 30 };
  }
  const cache = { mode: 'automatic' };
  const { config, warnings } = normalizeConfig({
    models: {
      deep: { model: 'test/deep', cache, capability: { high: 3 } },
      primary: { model: 'test/primary', cache, capability: { medium: 2 } },
      small: { model: 'test/small', cache, capability: { low: 1 } },
      docs: {
        model: 'test/docs',
        cache,
        capability: { low: 3 },
        billing: 'plan',
      },
      backup: { model: 'test/fallback', cache, thinkingLevels: ['low'] },
    },
    profiles: {
      balanced: {
        engine,
        activityPreset: 'off',
        high: { model: 'deep', thinking: 'high' },
        medium: { model: 'primary', thinking: 'medium', fallbacks: ['backup'] },
        low: { model: 'small', thinking: 'low' },
        activities: { docs: { low: { model: 'docs' } }, ...activities },
      },
    },
  });
  expect(warnings).toEqual([]);
  s.state.currentConfig = config;
  enableAdvisors(s);
  const answer = {
    tier: 'medium',
    confidence: 0.8,
    activity: 'code',
    phase: 'produce',
    relation: 'new-task',
  };
  const choice = (choice: string) => ({
    type: 'choice' as const,
    choice,
    confidence: 0.98,
    probabilities: { [choice]: 1 },
  });
  const classify = vi.mocked(s.registry.classify);
  classify.mockImplementation(async (target, context) => {
    const response = classifierResponse(target, context, answer.tier);
    const route = required(response.answers.route);
    return {
      ...response,
      answers: {
        route: { ...route, confidence: answer.confidence },
        activity: choice(answer.activity),
        phase: choice(answer.phase),
        continuity: choice(answer.relation),
      },
    };
  });
  const history: Context = { messages: [] };
  const turn = async (text = 'private input', retention?: CacheRetention) => {
    history.messages.push(
      ...userContext(text, history.messages.length + 1).messages,
    );
    native.branch.push(String(history.messages.length));
    const { result } = await consume(
      s.stream(history, undefined, 'transport-id', retention),
    );
    if (result.stopReason === 'stop')
      history.messages.push({ ...result, thinkingLevel: 'off' });
    answer.relation = 'continuation';
    return result;
  };
  const decision = () => required(s.state.lastDecision);
  const snapshot = () => required(decision().engine);
  const route = (ref: string) =>
    required(
      snapshot().routes.find((entry) => entry.pair.model === `test/${ref}`),
    );
  return {
    ...s,
    config,
    profile: required(config.profiles.balanced),
    modelsByName: required(config.models),
    answer,
    native,
    classify,
    history,
    turn,
    decision,
    snapshot,
    route,
  };
};

afterEach(() => vi.useRealTimers());

const replayDecision = (decision: RoutingDecision) => {
  const recorder = routerReplay.createRecorder();
  expect(recorder.record(decision.engine, decision)).toBe(true);
  const text = recorder.encode();
  expect(text).not.toMatch(/test\/|private input|native-owner/);
  const step = required(routerReplay.compare(text).steps[0]);
  expect(step.matchesRecorded).toBe(true);
  const { input } = required(routerReplay.parse(text).captures[0]);
  return { step, input };
};

describe('profile engine binding', () => {
  it.each([
    ['openai', 'cost', 'gpt-6.1-terra', 'xhigh'],
    ['openai', 'balanced', 'gpt-6.2-sol', 'medium'],
    ['openai', 'quality', 'gpt-6.2-sol', 'high'],
    ['personal', 'cost', 'claude-sonnet-5-6', 'medium'],
    ['personal', 'balanced', 'claude-opus-5-6', 'medium'],
    ['personal', 'quality', 'claude-opus-5-6', 'high'],
  ] as const)(
    'ranks and delegates the default %s hard-debug pair in %s mode',
    async (profile, mode, targetId, effort) => {
      const s = fixture();
      const entries = [
        ['openai-codex', 'gpt-6-luna', 1],
        ['openai-codex', 'gpt-6.1-terra', 2],
        ['openai-codex', 'gpt-6.2-sol', 4],
        ['openai-codex', 'gpt-6.3-astra', 8],
        ['anthropic', 'claude-haiku-5-5', 1],
        ['anthropic', 'claude-sonnet-5-6', 2],
        ['anthropic', 'claude-opus-5-6', 4],
      ] as const;
      s.models.push(
        ...entries.map(([provider, id, input]) =>
          model(id, {
            provider,
            thinkingLevelMap: { xhigh: 'xhigh' },
            cost: {
              input,
              output: input * 2,
              cacheRead: input / 10,
              cacheWrite: 0,
            },
          }),
        ),
      );
      const { config, warnings } = normalizeConfig({
        models: {
          ...defaults.models,
          terra: {
            model: 'openai-codex/gpt-6.1-terra',
            capability: { medium: 2, xhigh: 3 },
          },
          sol: {
            model: 'openai-codex/gpt-6.2-sol',
            capability: { medium: 3, high: 3, xhigh: 3 },
          },
          strong: {
            ...defaults.models.strong,
            capability: { medium: 3, high: 3, xhigh: 3 },
          },
          worker: {
            ...defaults.models.worker,
            capability: { low: 1, medium: 2, high: 2 },
          },
        },
        profiles: {
          balanced: {
            ...defaults.profiles[profile],
            engine: 'auto',
            mode,
            advisor: s.profile.advisor,
          },
        },
      });
      expect(warnings).toEqual([]);
      config.advisor = s.config.advisor;
      s.state.currentConfig = config;
      Object.assign(s.answer, {
        tier: 'high',
        activity: 'debug',
        phase: 'reason',
      });
      expect((await s.turn()).model).toBe(targetId);
      expect(s.classify).toHaveBeenCalledOnce();
      expect(s.delegate).toHaveBeenCalledOnce();
      expect(s.delegate.mock.calls[0]?.[2]?.reasoning).toBe(effort);
      expect(s.decision()).toMatchObject({ activity: 'debug', mode });
      expect(s.snapshot().result).toMatchObject({
        engine: 'auto',
        reason: 'ranked',
      });
    },
  );
  it.each([
    ['auto', 'produce', 'explicit'],
    ['auto', 'reason', 'reset'],
    ['auto', 'produce', 'unavailable'],
    ['auto', 'reason', 'undeclared'],
    ['shadow', 'reason', 'explicit'],
    ['shadow', 'produce', 'reset'],
    ['table', 'produce', 'explicit'],
  ] as const)(
    'resolves ops at each destination for %s %s with %s engineering ownership',
    async (engine, phase, ownership) => {
      const preference = phase === 'produce' ? 'code' : 'debug';
      const inherited = ownership === 'undeclared';
      const s = fixture(engine, {
        ops: {
          medium: { model: 'primary', thinking: 'low' },
          high: { model: 'small', thinking: 'high' },
        },
        [preference]: inherited
          ? { medium: { model: 'primary', thinking: 'high' } }
          : { high: ownership === 'reset' ? null : { model: 'docs' } },
      });
      if (ownership === 'unavailable')
        required(s.models.find((m) => m.id === 'docs')).input = ['image'];
      s.answer.activity = 'ops';
      s.answer.phase = phase;
      const engineering = { code: 3, debug: 3, ops: 0 };
      required(s.modelsByName.deep).capability = { high: engineering };
      required(s.modelsByName.docs).capability = { high: engineering };
      required(s.modelsByName.small).capability = {
        high: { ops: 3, default: 0 },
      };
      required(s.modelsByName.primary).capability = { low: 1, high: 1 };
      const cell = inherited
        ? 'ops'
        : ownership === 'explicit'
          ? preference
          : undefined;
      const activity = inherited ? 'ops' : preference;
      const initial = inherited ? preference : 'ops';
      expect((await s.turn()).model).toBe(
        engine !== 'auto'
          ? 'primary'
          : inherited
            ? 'small'
            : cell
              ? 'docs'
              : 'deep',
      );
      expect(s.decision()).toMatchObject({
        activityPreference: preference,
        activity: engine === 'auto' ? activity : initial,
        routeCell: engine === 'auto' ? cell : initial,
      });
      const { result, input, routes } = s.snapshot();
      const destination = required(
        input.candidates.find((c) => c.tier === 'high' && c.cell === cell),
      );
      expect(routes.find((r) => r.id === destination.id)?.rating).toMatchObject(
        { matched: activity, score: 3 },
      );
      if (engine !== 'auto') expect(result.servedId).toBe(input.tableId);
      if (engine === 'shadow')
        expect(result.shadow?.servedId).toBe(destination.id);
      const replay = replayDecision(s.decision());
      const choice =
        engine === 'shadow'
          ? replay.step.baseline.shadow
          : replay.step.baseline;
      expect(
        replay.input.candidates.find((c) => c.id === choice?.servedId),
      ).toMatchObject({
        tier: engine === 'table' ? 'medium' : 'high',
      });
      expect(
        replay.input.candidates.find((c) => c.id === choice?.servedId)?.cell,
      ).toBe(engine === 'table' ? initial : cell);
      expect(s.delegate).toHaveBeenCalledOnce();
    },
  );

  it.each(['auto', 'shadow', 'table'] as const)(
    'executes %s over exact effort/activity, one classifier proposal and no extra generation',
    async (engine) => {
      const s = fixture(engine);
      required(s.modelsByName.small).capability = {
        low: { code: 3, default: 0 },
      };
      const result = await s.turn();
      expect(result.model).toBe(engine === 'auto' ? 'small' : 'primary');
      expect(s.classify).toHaveBeenCalledOnce();
      expect(s.delegate).toHaveBeenCalledOnce();
      const stamp = s.snapshot();
      expect(stamp.input.candidates).toHaveLength(4);
      expect(stamp.input.tableId).toBe(s.route('primary').id);
      expect(stamp.result.engine).toBe(engine);
      expect(stamp.result.servedId).toBe(s.route(result.model).id);
      expect(stamp.result.shadow?.servedId).toBe(
        engine === 'shadow' ? s.route('small').id : undefined,
      );
      expect(s.route('small').rating).toMatchObject({
        score: 3,
        matched: 'code',
      });
      expect(stamp.routes.map(({ pair }) => pair.model)).not.toContain(
        'test/fallback',
      );
      expect(JSON.stringify(stamp.input)).not.toMatch(
        /private|native-owner|test\/|transport-id/,
      );
      expect(
        selectEngineRoute(JSON.parse(JSON.stringify(stamp.input))),
      ).toEqual(stamp.result);
      expect(snapshotDecision(s.decision())).not.toHaveProperty('engine');
      await consume(s.stream({ messages: s.history.messages.slice(0, 1) }));
      expect(s.classify).toHaveBeenCalledOnce();
      expect(s.snapshot().input.bypass).toBe('reuse');
      expect(s.snapshot().input.advice).toBeUndefined();
      expect(s.decision().targetModelId).toBe(result.model);
    },
  );

  it('keeps pins, budget, explicit user controls, overrides and advisor failure ahead of ranking', async () => {
    const s = fixture();
    required(s.modelsByName.small).capability = { low: 3 };
    s.state.pinnedTierByProfile.balanced = 'high';
    expect((await s.turn()).model).toBe('deep');
    expect(s.snapshot().input.bypass).toBe('pin');
    delete s.state.pinnedTierByProfile.balanced;
    s.config.maxSessionBudget = 0;
    expect((await s.turn()).model).toBe('primary');
    expect(s.snapshot().input.bypass).toBe('budget');
    expect(s.classify).not.toHaveBeenCalled();
    delete s.config.maxSessionBudget;
    s.state.thinkingByProfile.balanced = { high: 'low' };
    expect((await s.turn('maxthink this')).model).toBe('deep');
    expect(s.snapshot().input.bypass).toBe('control');
    expect(s.decision().thinking).toBe('low');
    s.classify.mockRejectedValueOnce(new Error('unavailable'));
    expect((await s.turn()).model).toBe('primary');
    expect(s.snapshot().input.bypass).toBe('no-advice');
    expect(s.decision().advisor).toBe('classifier-fallback');
  });

  it('fences reversible engine changes and rejects an engine changed during initial advice', async () => {
    const s = fixture('table');
    required(s.modelsByName.small).capability = { low: 3 };
    expect((await s.turn()).model).toBe('primary');
    s.state.engineOverride = 'auto';
    expect((await s.turn()).model).toBe('small');
    expect(s.snapshot().input.continuing).toBe(false);
    s.state.engineOverride = undefined;
    expect((await s.turn()).model).toBe('primary');
    const original = required(s.classify.getMockImplementation());
    s.classify.mockImplementationOnce(async (...args) => {
      s.state.engineOverride = 'shadow';
      return original(...args);
    });
    expect((await s.turn()).stopReason).toBe('aborted');
    expect(s.delegate).toHaveBeenCalledTimes(3);
  });
});

describe('unmarked intercom cache gate', () => {
  it.each([
    ['table', 'weak', true],
    ['auto', 'weak', true],
    ['shadow', 'weak', true],
    ['table', 'no-advice', true],
    ['table', 'strong', false],
    ['auto', 'strong', false],
    ['table', 'steering', false],
    ['table', 'typed', false],
    ['table', 'ambiguous', false],
    ['auto', 'expired', false],
    ['auto', 'removed', false],
  ] as const)(
    'uses the warm prior model in %s for %s only if allowed',
    async (engine, kind, held) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const s = fixture(engine);
      const manager = SessionManager.inMemory();
      s.state.lastExtensionContext = {
        ...required(s.state.lastExtensionContext),
        sessionManager: manager,
      };
      const prior = required(s.models.find((target) => target.id === 'small'));
      prior.contextWindow = 8_192;
      const input = () => ({
        messages: convertToLlm(manager.buildSessionContext().messages),
      });
      const usage = {
        ...message().usage,
        input: 500,
        output: 0,
        cacheRead: 2_500,
        totalTokens: 3_000,
      };
      manager.appendMessage({
        role: 'user',
        content: 'Synthetic original assignment',
        timestamp: Date.now(),
      });
      s.answer.tier = 'low';
      s.delegate.mockReturnValueOnce(
        events({
          type: 'done',
          reason: 'stop',
          message: message({ model: 'small', usage }),
        }),
      );
      const first = (await consume(s.stream(input()))).result;
      expect(s.delegate.mock.calls[0]?.[0].id).toBe('small');
      manager.appendMessage(first);
      vi.setSystemTime(Date.now() + (kind === 'expired' ? 900_000 : 50));
      const next = 'Synthetic new assignment';
      if (kind === 'typed' || kind === 'ambiguous')
        manager.appendMessage({
          role: 'user',
          content: next,
          timestamp: Date.now(),
        });
      if (kind !== 'typed')
        manager.appendCustomMessageEntry(
          'intercom_message',
          next,
          true,
          kind === 'steering' ? { router: { intent: 'steering' } } : undefined,
        );
      if (kind === 'removed') prior.input = ['image'];
      s.answer.tier = 'high';
      s.answer.confidence = kind === 'strong' ? 0.99 : 0.8;
      if (kind === 'no-advice') {
        const classify = required(s.classify.getMockImplementation());
        s.classify.mockImplementationOnce(async (...args) => ({
          ...(await classify(...args)),
          answers: {},
        }));
      }

      await consume(s.stream(input()));
      const expected = held ? 'small' : 'deep';
      expect(s.delegate.mock.calls[1]?.[0].id).toBe(expected);
      const { input: facts, result } = s.snapshot();
      expect(result.reason === 'intercom-cost').toBe(held);
      expect(facts.continuing).toBe(false);
      expect(facts.incumbentId).toBeUndefined();
      expect(facts.dwellRequests).toBe(0);
      const replay = replayDecision(s.decision());
      expect(replay.step.matchesRecorded).toBe(true);
      const baseline = selectEngineRoute({
        ...replay.input,
        intercomCache: undefined,
        scope: 'test',
        votes: undefined,
      });
      expect(baseline.servedId).toBe(replay.step.baseline.proposedId);
      expect(baseline.servedId !== replay.step.baseline.servedId).toBe(held);
      expect(s.classify).toHaveBeenCalledTimes(2);
    },
  );
});

describe('successful native evidence', () => {
  it.each(['begin', 'record'])(
    'keeps the native result if replay %s throws',
    async (stage) => {
      const s = fixture();
      const fail = () => {
        throw new Error('PRIVATE-observer');
      };
      Object.assign(s.actions, {
        beginReplay: stage === 'begin' ? fail : () => fail,
      });
      expect((await s.turn()).stopReason).toBe('stop');
      expect(s.classify).toHaveBeenCalledOnce();
      expect(s.delegate).toHaveBeenCalledOnce();
      expect(s.decision().generation?.reportedCostUsd).toBe(0.01);
    },
  );

  it('retains a catalog premium over reads including Pi long writes without changing usage totals', async () => {
    const s = fixture();
    s.delegate.mockReturnValueOnce(
      events({
        type: 'done',
        reason: 'stop',
        message: message({
          usage: {
            ...message().usage,
            cacheWrite: 100,
            cacheWrite1h: 80,
            totalTokens: 102,
          },
        }),
      }),
    );
    await s.turn();
    const saved = snapshotDecision(s.decision());
    const premium = (80 * 8 + 20 * 5 - 100 * 0.4) / 1_000_000;
    expect(saved.observation?.writePremiumUsd).toBeCloseTo(premium, 10);
    expect(saved.observation?.lossUsd).toBe(0);
    expect(aggregateDecisions([saved]).cache.writePremium.usd).toBeCloseTo(
      premium,
      10,
    );
    expect(saved.generation?.reportedCostUsd).toBe(0.01);
  });

  it.each(['auto', 'table', 'shadow'] as const)(
    'holds the actual fallback for %s votes when the primary stays eligible',
    async (engine) => {
      const s = fixture(engine);
      if (engine !== 'auto') s.profile.switchPolicy = { stability: true };
      required(s.modelsByName.backup).billing = 'plan';
      s.delegate.mockReturnValueOnce(failure());
      expect((await s.turn()).model).toBe('fallback');
      s.answer.tier = 'high';
      expect((await s.turn()).model).toBe('fallback');
      const { input, result } = s.snapshot();
      expect(input).toMatchObject({
        continuing: true,
        dwellRequests: 1,
        incumbentId: s.route('fallback').id,
      });
      expect(input.candidates.map((c) => c.id)).toContain(
        s.route('primary').id,
      );
      expect(input.candidates.map((c) => c.id)).not.toContain(
        input.incumbentId,
      );
      expect(result).toMatchObject({
        servedId: input.incumbentId,
        proposedId: s.route('deep').id,
        reason: 'votes',
      });
      expect(s.decision()).toMatchObject({
        thinking: 'low',
        isFallback: true,
        proposedRoute: { model: 'test/deep' },
      });
      expect(s.delegate.mock.calls.at(-1)?.[2]?.reasoning).toBe('low');
      expect(snapshotDecision(s.decision()).observation).toMatchObject({
        selectionMatched: true,
        selectedBilling: 'plan',
      });
      const { step } = replayDecision(s.decision());
      expect(step.baseline).toMatchObject({
        reason: 'votes',
        held: true,
        proposedTier: 'high',
        servedTier: 'medium',
      });
      if (engine === 'shadow')
        expect(step.baseline.shadow).toMatchObject({
          reason: 'votes',
          held: true,
          servedTier: 'medium',
        });
      expect((await s.turn()).model).toBe('deep');
      expect(s.snapshot().input.dwellRequests).toBe(2);
      expect(replayDecision(s.decision()).step.baseline.held).toBe(false);
      expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
        'primary',
        'fallback',
        'fallback',
        'deep',
      ]);
    },
  );

  it('gates a return to the same cell primary on fallback dwell and comparable payback', async () => {
    const s = fixture();
    s.profile.switchPolicy = { minDwellRequests: 2 };
    const backup = required(s.modelsByName.backup);
    backup.capability = { low: 2 };
    backup.billing = 'plan';
    s.delegate.mockReturnValueOnce(failure());
    expect((await s.turn()).model).toBe('fallback');
    for (const reason of ['dwell', 'payback']) {
      expect((await s.turn()).model).toBe('fallback');
      const { input, result } = s.snapshot();
      expect(input.fallbackIncumbent).toMatchObject({
        score: 2,
        billing: 'plan',
      });
      expect(result).toMatchObject({
        servedId: s.route('fallback').id,
        proposedId: s.route('primary').id,
        reason,
      });
      expect(s.route('primary').comparison?.horizonDeltaUsd).toBeGreaterThan(0);
      expect(s.decision().proposedRoute).toMatchObject({
        model: 'test/primary',
        thinking: 'medium',
      });
      expect(replayDecision(s.decision()).step.baseline).toMatchObject({
        held: true,
        reason,
      });
    }
  });

  it('keeps only the eligible ops fallback until an explicit engineering destination wins the vote', async () => {
    const s = fixture('auto', {
      ops: { medium: { model: 'primary' }, high: { model: 'docs' } },
      code: { high: { model: 'deep' } },
    });
    s.answer.activity = 'ops';
    required(s.modelsByName.backup).capability = { low: { ops: 2, code: 3 } };
    s.delegate.mockReturnValueOnce(failure());
    expect((await s.turn()).model).toBe('fallback');
    s.answer.tier = 'high';
    expect((await s.turn()).model).toBe('fallback');
    expect(s.snapshot().input.fallbackIncumbent).toMatchObject({
      activityEligible: true,
      cell: 'ops',
      score: 2,
    });
    expect(s.decision()).toMatchObject({
      activity: 'ops',
      activityPreference: 'code',
      routeCell: 'ops',
      proposedRoute: { model: 'test/deep', activity: 'code' },
    });
    expect(replayDecision(s.decision()).step.baseline.reason).toBe('votes');
    expect((await s.turn()).model).toBe('deep');
    expect(s.decision()).toMatchObject({ activity: 'code', routeCell: 'code' });
  });

  it('does not hold a successful fallback missing from the new validated attempts', async () => {
    const s = fixture();
    s.delegate.mockReturnValueOnce(failure());
    expect((await s.turn()).model).toBe('fallback');
    required(s.models.find((m) => m.id === 'fallback')).input = ['image'];
    s.answer.tier = 'high';
    expect((await s.turn()).model).toBe('deep');
    const { input } = s.snapshot();
    expect(input.continuing).toBe(false);
    expect(input.fallbackIncumbent).toBeUndefined();
    expect(input.incumbentId).toBeUndefined();
    expect(s.route('deep').comparison).toBeUndefined();
  });

  it.each(['reject', 'retry'])(
    'preserves explicit order after %s of a held fallback without restarting its primary',
    async (outcome) => {
      const s = fixture();
      required(s.profile.medium).fallbacks = [
        'test/fallback',
        'test/docs',
        'test/small',
      ];
      s.delegate.mockReturnValueOnce(failure());
      expect((await s.turn()).model).toBe('fallback');
      s.answer.tier = 'high';
      if (outcome === 'reject')
        s.actions.beginRequest.mockReturnValue(({ stage, decision }) => {
          if (stage === 'generating' && decision?.targetModelId === 'fallback')
            required(s.models.find((m) => m.id === 'fallback')).input = [
              'image',
            ];
        });
      else s.delegate.mockReturnValueOnce(failure());
      expect((await s.turn()).model).toBe('docs');
      expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
        'primary',
        'fallback',
        ...(outcome === 'retry' ? ['fallback'] : []),
        'docs',
      ]);
      expect(s.snapshot().result.reason).toBe('votes');
      expect(snapshotDecision(s.decision()).observation?.selectionMatched).toBe(
        false,
      );
      expect((await s.turn()).model).toBe('docs');
      expect(s.snapshot().input.votes).toBeUndefined();
      expect(s.snapshot().input.dwellRequests).toBe(1);
    },
  );

  it.each([
    ['auto', 0.8, 'primary', 'primary'],
    ['auto', 0.95, 'small', 'small'],
    ['shadow', 0.8, 'small', 'primary'],
  ] as const)(
    'binds live effort rungs and replays %s at %s confidence',
    async (engine, confidence, served, adaptive) => {
      const s = fixture(engine);
      s.profile.low = { model: 'test/primary', thinking: 'low' };
      s.profile.high = { model: 'test/primary', thinking: 'medium' };
      s.profile.medium = { model: 'test/small', thinking: 'medium' };
      s.profile.switchPolicy = { upgradeVotes: 1 };
      required(s.modelsByName.primary).capability = { low: 1, medium: 2 };
      required(s.modelsByName.small).capability = { medium: 3 };
      const away = required(s.registry.find('test', 'small'));
      away.cost.input = 5;
      away.cost.cacheRead = 0.5;
      away.contextWindow = 128_000;
      required(s.registry.find('test', 'primary')).cost.output = 100;
      const reply = message({ model: 'primary' });
      Object.assign(reply.usage, {
        input: 1,
        output: 1_000,
        totalTokens: 1_001,
      });
      s.delegate.mockReturnValueOnce(
        events({ type: 'done', reason: 'stop', message: reply }),
      );
      s.answer.tier = 'low';
      expect((await s.turn()).model).toBe('primary');
      const initial = s.snapshot().input;
      expect(initial.advice).toMatchObject({
        tier: 'low',
        topChoiceConfidence: 0.8,
      });
      const startingRung = required(
        initial.candidates.find((c) => c.tier === 'low' && !c.cell),
      );
      const nextRung = required(
        initial.candidates.find((c) => c.tier === 'high' && !c.cell),
      );
      expect(nextRung.horizonUpperUsd).toBeGreaterThan(0);
      expect(startingRung).toMatchObject({
        effort: 'low',
        modelId: nextRung.modelId,
        horizonUpperUsd: nextRung.horizonUpperUsd,
        score: 1,
      });
      expect(s.snapshot().result.servedId).toBe(startingRung.id);
      expect(s.delegate.mock.calls[0]?.[2]?.reasoning).toBe('low');
      s.answer.tier = 'medium';
      s.answer.confidence = confidence;
      expect((await s.turn()).model).toBe(served);
      expect(s.delegate.mock.calls[1]?.[2]?.reasoning).toBe('medium');
      expect(s.delegate).toHaveBeenCalledTimes(2);
      expect(s.classify).toHaveBeenCalledTimes(2);

      const { input, result, routes } = s.snapshot();
      const choice = engine === 'shadow' ? result.shadow : result;
      const selected = required(routes.find((r) => r.id === choice?.servedId));
      expect(selected.pair.model).toBe(`test/${adaptive}`);
      const incumbent = required(
        input.candidates.find((c) => c.id === input.incumbentId),
      );
      const preferred = required(
        input.candidates.find((c) => c.tier === 'high' && !c.cell),
      );
      expect(preferred.modelId).toBe(incumbent.modelId);
      expect(preferred.effort).toBe('medium');
      const replay = replayDecision(s.decision());
      const compared =
        engine === 'shadow'
          ? replay.step.baseline.shadow
          : replay.step.baseline;
      expect(compared?.servedTier).toBe(
        adaptive === 'primary' ? 'high' : 'medium',
      );
    },
  );

  it.each([
    ['auto', undefined, 0, 'deep', 'payback'],
    ['auto', 'apply', 0, 'deep', 'payback'],
    ['auto', 'shadow', 0, 'small', 'ranked'],
    ['auto', 'off', 0, 'small', 'ranked'],
    ['shadow', undefined, 0, 'small', 'payback'],
    ['auto', undefined, 1, 'deep', 'payback'],
  ] as const)(
    'uses a scoped short return for %s with returnRule=%s and lookback=%i',
    async (engine, returnRule, lookbackRequests, served, reason) => {
      const s = fixture(engine);
      s.profile.switchPolicy = {
        minDwellRequests: 0,
        downgradeVotes: 1,
        returnRule,
        horizonRequests: 20,
      };
      required(s.modelsByName.deep).cache = {
        mode: 'explicit',
        lookbackRequests,
      };
      required(s.registry.find('test', 'small')).cost.input = 0.5;
      for (const target of s.models) target.contextWindow = 128_000;
      const reply = message({ model: 'deep' });
      Object.assign(reply.usage, {
        input: 1,
        cacheWrite: 99_998,
        output: 0,
        totalTokens: 99_999,
      });
      s.delegate.mockReturnValueOnce(
        events({ type: 'done', reason: 'stop', message: reply }),
      );
      s.answer.tier = 'high';
      expect((await s.turn()).model).toBe('deep');
      s.answer.tier = 'low';
      s.answer.phase = 'report';
      expect((await s.turn('go')).model).toBe(served);
      expect(s.delegate).toHaveBeenCalledTimes(2);
      expect(s.classify).toHaveBeenCalledTimes(2);
      const { input } = s.snapshot();
      expect(input.advice?.shortWork).toBe(true);
      const small = required(
        input.candidates.find((c) => c.id === s.route('small').id),
      );
      if (returnRule === 'off' || lookbackRequests === 1)
        expect(small.shortDeltaUsd).toBeUndefined();
      else expect(small.shortDeltaUsd).toBeGreaterThan(0);
      // A loss at the long lookback does not establish loss after just one request.
      if (lookbackRequests === 1)
        expect(s.route('small').comparison?.returnPenaltyUsd).toBeGreaterThan(
          0,
        );
      if (returnRule !== 'apply') expect(small.horizonDeltaUsd).toBeLessThan(0);
      const { step } = replayDecision(s.decision());
      expect(
        engine === 'shadow' ? step.baseline.shadow : step.baseline,
      ).toMatchObject({ reason });
    },
  );

  it.each([
    ['auto', 'report', 'small', 'low'],
    ['auto', 'execute', 'primary', 'medium'],
    ['shadow', 'report', 'small', 'low'],
  ] as const)(
    'chooses a paying short competitor for %s %s in the same matrix',
    async (engine, phase, served, adaptiveTier) => {
      const s = fixture(engine);
      s.profile.switchPolicy = {
        horizonRequests: 20,
        minDwellRequests: 0,
        downgradeVotes: 1,
      };
      required(s.modelsByName.deep).cache = {
        mode: 'automatic',
        lookbackRequests: 0,
      };
      required(s.modelsByName.primary).cache = { mode: 'explicit' };
      required(s.modelsByName.primary).capability = { medium: 1 };
      for (const model of s.models) model.contextWindow = 128_000;
      Object.assign(required(s.registry.find('test', 'deep')).cost, {
        input: 3,
        cacheRead: 2,
      });
      Object.assign(required(s.registry.find('test', 'primary')).cost, {
        cacheWrite: 3,
        cacheRead: 0.1,
      });
      Object.assign(required(s.registry.find('test', 'small')).cost, {
        input: 0.3,
        cacheRead: 0.3,
      });
      const reply = message({ model: 'deep' });
      Object.assign(reply.usage, {
        input: 99_999,
        output: 0,
        totalTokens: 99_999,
      });
      s.delegate.mockReturnValueOnce(
        events({ type: 'done', reason: 'stop', message: reply }),
      );
      s.answer.tier = 'high';
      expect((await s.turn()).model).toBe('deep');
      s.answer.tier = 'low';
      s.answer.phase = phase;
      const next = await s.turn('go');
      const { input, result } = s.snapshot();
      const primary = required(
        input.candidates.find((c) => c.id === s.route('primary').id),
      );
      const small = required(
        input.candidates.find((c) => c.id === s.route('small').id),
      );
      expect(primary.horizonUpperUsd).toBeLessThan(
        required(small.horizonUpperUsd),
      );
      if (phase === 'report') {
        expect(primary.shortDeltaUsd).toBeGreaterThan(0);
        expect(small.shortDeltaUsd).toBeLessThan(0);
      } else {
        expect(primary.shortDeltaUsd).toBeUndefined();
        expect(small.shortDeltaUsd).toBeUndefined();
      }
      expect(next.model).toBe(served);
      const compared = engine === 'shadow' ? result.shadow : result;
      expect(compared?.servedId).toBe(
        adaptiveTier === 'low' ? small.id : primary.id,
      );
      if (engine === 'shadow') expect(result.servedId).toBe(input.tableId);
      expect(s.delegate).toHaveBeenCalledTimes(2);
      expect(s.classify).toHaveBeenCalledTimes(2);
      const replay = replayDecision(s.decision());
      const replayed =
        engine === 'shadow'
          ? replay.step.baseline.shadow
          : replay.step.baseline;
      expect(replayed?.servedTier).toBe(adaptiveTier);
    },
  );

  it.each([
    [0.89, 'deep', 'payback'],
    [0.95, 'primary', 'ranked'],
  ] as const)(
    'permits only decisive advice to override positive short cost for an already adequate incumbent (%f)',
    async (confidence, served, reason) => {
      const s = fixture();
      delete s.profile.high;
      s.profile.low = { model: 'test/deep', thinking: 'low' };
      s.profile.switchPolicy = { upgradeVotes: 1, horizonRequests: 20 };
      Object.assign(required(s.modelsByName.deep), {
        cache: { mode: 'automatic', lookbackRequests: 0 },
        capability: { low: 2 },
      });
      Object.assign(required(s.modelsByName.primary), {
        cache: { mode: 'explicit' },
        capability: { medium: 3 },
      });
      for (const model of s.models) model.contextWindow = 128_000;
      Object.assign(required(s.registry.find('test', 'deep')).cost, {
        input: 3,
        cacheRead: 2,
        output: 100,
      });
      Object.assign(required(s.registry.find('test', 'primary')).cost, {
        cacheWrite: 45,
        cacheRead: 0.1,
        output: 1,
      });
      const reply = message({ model: 'deep' });
      Object.assign(reply.usage, {
        input: 99_999,
        output: 10_000,
        totalTokens: 109_999,
      });
      s.delegate.mockReturnValueOnce(
        events({ type: 'done', reason: 'stop', message: reply }),
      );
      s.answer.tier = 'low';
      expect((await s.turn()).model).toBe('deep');
      s.answer.tier = 'medium';
      s.answer.phase = 'report';
      s.answer.confidence = confidence;
      const next = await s.turn('go');
      const { input, result } = s.snapshot();
      expect(input.advice).toMatchObject({
        shortWork: true,
        tier: 'medium',
        topChoiceConfidence: confidence,
      });
      expect(
        input.candidates.find((c) => c.id === input.incumbentId)?.score,
      ).toBe(2);
      expect(
        input.candidates.find((c) => c.id === s.route('primary').id)
          ?.shortDeltaUsd,
      ).toBeGreaterThan(0);
      expect(result.reason).toBe(reason);
      expect(next.model).toBe(served);
    },
  );

  it('gates upgrades using fresh accepted votes and counts only completed generations', async () => {
    const s = fixture();
    expect((await s.turn()).model).toBe('primary');
    s.answer.tier = 'high';
    expect((await s.turn()).model).toBe('primary');
    expect(s.snapshot().input).toMatchObject({
      continuing: true,
      dwellRequests: 1,
      advice: { tier: 'high', topChoiceConfidence: 0.8 },
    });
    expect(s.snapshot().result).toMatchObject({
      reason: 'votes',
      votes: { auto: { count: 1 } },
    });
    expect(s.decision().proposedRoute?.model).toBe('test/deep');
    expect((await s.turn()).model).toBe('deep');
    expect(s.snapshot().input.dwellRequests).toBe(2);
    expect(s.snapshot().result.votes?.auto).toBeUndefined();
    await s.turn();
    expect(s.snapshot().input.dwellRequests).toBe(1);
    expect(s.snapshot().input.votes).toBeUndefined();
  });

  it.each(['shadow', 'table'] as const)(
    'applies explicit %s stability and reports post-gate Shadow instead of its proposal',
    async (engine) => {
      const s = fixture(engine);
      s.profile.switchPolicy = { stability: true };
      await s.turn();
      s.answer.tier = 'high';
      expect((await s.turn()).model).toBe('primary');
      const { result } = s.snapshot();
      expect(result.reason).toBe('votes');
      if (engine === 'shadow')
        expect(result.shadow).toMatchObject({
          reason: 'votes',
          proposedId: s.route('deep').id,
          servedId: s.route('primary').id,
        });
      expect((await s.turn()).model).toBe('deep');
      expect(s.classify).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    [5, 'explicit', 0.195, 'payback'],
    [8, 'explicit', 0.24, 'payback'],
    [9, 'explicit', 0.255, 'ranked'],
    [5, 'unknown', 0.675, 'payback'],
  ] as const)(
    'ranks by upper costs but requires strict Sol → Terra savings over %i requests with %s target cache',
    async (horizonRequests, mode, upper, reason) => {
      const s = fixture();
      s.profile.switchPolicy = {
        horizonRequests,
        minDwellRequests: 0,
        downgradeVotes: 1,
      };
      required(s.modelsByName.deep).cache = undefined;
      required(s.modelsByName.small).cache = { mode };
      required(s.modelsByName.primary).capability = undefined;
      for (const target of s.models) target.contextWindow = 128_000;
      required(s.registry.find('test', 'deep')).cost = required(
        runtimeCosts['gpt-6.2-sol'],
      );
      required(s.registry.find('test', 'small')).cost = required(
        runtimeCosts['gpt-6.1-terra'],
      );
      const reply = message({ model: 'deep' });
      // The next one-token user message brings the prompt to exactly 100k.
      Object.assign(reply.usage, {
        input: 97_999,
        output: 2_000,
        totalTokens: 99_999,
      });
      s.delegate.mockReturnValueOnce(
        events({ type: 'done', reason: 'stop', message: reply }),
      );
      s.answer.tier = 'high';
      expect((await s.turn()).model).toBe('deep');
      s.answer.tier = 'low';
      s.answer.phase = 'execute';
      const result = await s.turn('go');
      const { input } = s.snapshot();
      const stay = required(
        input.candidates.find((c) => c.id === input.incumbentId),
      );
      const move = required(
        input.candidates.find((c) => c.id === s.route('small').id),
      );
      expect(stay.horizonUpperUsd).toBeCloseTo(0.27 * horizonRequests, 10);
      expect(move.horizonUpperUsd).toBeCloseTo(upper, 10);
      expect(move.horizonDeltaUsd).toBeCloseTo(
        upper - 0.03 * horizonRequests,
        10,
      );
      expect(s.snapshot().result).toMatchObject({
        proposedId: move.id,
        reason,
      });
      expect(result.model).toBe(reason === 'ranked' ? 'small' : 'deep');
      expect(replayDecision(s.decision()).step.baseline.reason).toBe(reason);
    },
  );

  it('does not infer payback when the incumbent has no usable read tariff', async () => {
    const s = fixture();
    s.profile.switchPolicy = { minDwellRequests: 0, downgradeVotes: 1 };
    required(s.modelsByName.deep).cache = { mode: 'unknown' };
    required(s.registry.find('test', 'deep')).cost.cacheRead = 0;
    s.answer.tier = 'high';
    expect((await s.turn()).model).toBe('deep');
    s.answer.tier = 'low';
    s.answer.phase = 'report';
    expect((await s.turn()).model).toBe('deep');
    expect(s.snapshot().result.reason).toBe('payback');
    expect(s.route('deep').price).toBeUndefined();
    expect(s.route('small').price?.upperUsd).toBeGreaterThan(0);
    expect(s.route('small').comparison).toBeUndefined();
  });

  it('does not quote a short return based on a phase before a later notification', async () => {
    const s = fixture();
    const manager = SessionManager.inMemory();
    s.state.lastExtensionContext = {
      ...required(s.state.lastExtensionContext),
      sessionManager: manager,
    };
    s.profile.switchPolicy = { minDwellRequests: 0, downgradeVotes: 1 };
    required(s.modelsByName.deep).cache = {
      mode: 'automatic',
      lookbackRequests: 0,
    };
    const goal = {
      role: 'user' as const,
      content: 'work on the original goal',
      timestamp: 1,
    };
    manager.appendMessage(goal);
    s.answer.tier = 'high';
    const { result: first } = await consume(s.stream({ messages: [goal] }));
    expect(first.model).toBe('deep');
    manager.appendMessage(first);
    const next = {
      role: 'user' as const,
      content: 'continue that goal',
      timestamp: 2,
    };
    manager.appendMessage(next);
    manager.appendCustomMessageEntry(
      'subagent-notify',
      'background check finished',
      true,
    );
    const entry = required(manager.getBranch().at(-1));
    const notification = {
      role: 'user' as const,
      content: 'background check finished',
      timestamp: Date.parse(entry.timestamp),
    };
    Object.assign(s.answer, {
      tier: 'low',
      phase: 'report',
      relation: 'continuation',
    });
    const { result } = await consume(
      s.stream({ messages: [goal, first, next, notification] }),
    );
    const { input } = s.snapshot();
    expect(input.continuing).toBe(true);
    expect(input.advice).toMatchObject({
      tier: 'low',
      semanticProgress: false,
    });
    expect(input.advice?.shortWork).toBeUndefined();
    expect(
      input.candidates.every(
        (candidate) => candidate.shortDeltaUsd === undefined,
      ),
    ).toBe(true);
    expect(s.snapshot().result.reason).toBe('progress');
    expect(result.model).toBe('deep');
    expect(s.classify).toHaveBeenCalledTimes(2);
  });

  it('requires fresh semantic progress, probability and payback to downgrade a continuing goal', async () => {
    const s = fixture();
    s.profile.switchPolicy = { minDwellRequests: 0, downgradeVotes: 1 };
    s.answer.tier = 'high';
    await s.turn();
    s.answer.tier = 'low';
    expect((await s.turn('tests passed; commit')).model).toBe('deep');
    expect(s.snapshot().result.reason).toBe('progress');
    s.answer.phase = 'execute';
    expect((await s.turn()).model).toBe('small');
    expect(s.route('small').comparison?.horizonDeltaUsd).toBeLessThan(0);
    expect(s.snapshot().input.advice).toMatchObject({
      semanticProgress: true,
      routeProbability: 1,
    });
  });

  it.each([
    'owner',
    'branch',
    'config',
    'policy',
    'cut',
    'reset',
    'new-task',
    'epoch',
  ])('never transports votes across %s', async (boundary) => {
    const s = fixture();
    await s.turn();
    s.answer.tier = 'high';
    await s.turn();
    expect(s.snapshot().result.reason).toBe('votes');
    if (boundary === 'owner') s.native.owner = 'other';
    if (boundary === 'branch') s.native.branch = ['sibling'];
    if (boundary === 'config')
      s.state.currentConfig = structuredClone(s.config);
    if (boundary === 'policy') s.config.sessionPolicy = { minDwellRequests: 1 };
    if (boundary === 'cut') s.history.messages.splice(0, 2);
    if (boundary === 'reset') required(s.state.resetProviderLearning)();
    if (boundary === 'new-task') s.answer.relation = 'new-task';
    if (boundary === 'epoch') s.state.requestEpoch = 1;
    expect((await s.turn()).model).toBe('deep');
    expect(s.snapshot().input).toMatchObject({
      continuing: false,
      dwellRequests: 0,
    });
    expect(s.snapshot().input.votes).toBeUndefined();
    if (boundary !== 'new-task')
      expect(s.route('primary').cache?.condition).toBe('cold');
  });

  it.each([false, true])(
    'lets an equal-rated polling target move without a checkpoint only when it pays back (expired: %s)',
    async (expired) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const s = fixture();
      s.profile.switchPolicy = { minDwellRequests: 0, horizonRequests: 1 };
      required(s.modelsByName.small).capability = { low: 3 };
      const small = required(s.models.find((target) => target.id === 'small'));
      small.contextWindow = 8_192;
      small.cost = { input: 2, output: 4, cacheRead: 0.2, cacheWrite: 2.5 };
      const usage = {
        ...message().usage,
        input: 0,
        cacheRead: 3_000,
        output: 0,
        totalTokens: 3_000,
      };
      s.delegate.mockReturnValueOnce(
        events({
          type: 'done',
          reason: 'stop',
          message: message({ model: 'deep', usage }),
        }),
      );
      s.answer.tier = 'high';
      expect((await s.turn('maxthink Poll the fixture')).model).toBe('deep');
      expect(s.delegate.mock.calls[0]?.[0].id).toBe('deep');
      vi.setSystemTime(Date.now() + (expired ? 900_000 : 100));
      s.answer.tier = 'low';
      const result = await s.turn('Check again');
      expect(s.route('deep').cache?.condition).toBe(
        expired ? 'expired' : 'recent',
      );
      expect(s.decision().classification).toMatchObject({
        outcome: 'selected',
      });
      expect(s.snapshot().input.advice?.semanticProgress).toBe(false);
      expect(result.model).toBe(expired ? 'small' : 'deep');
      expect(replayDecision(s.decision()).step.matchesRecorded).toBe(true);
    },
  );

  it('uses retention and public promptCache expiry, and resets after mismatched generation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const s = fixture();
    await s.turn('first', 'long');
    vi.setSystemTime(Date.now() + 15_000);
    await s.turn();
    expect(s.route('primary').cache).toMatchObject({
      condition: 'recent',
      ageMs: 15_000,
      readTokens: 1,
    });
    expect(s.snapshot().loss).toMatchObject({ cause: 'unknown', tokens: 1 });
    vi.setSystemTime(Date.now() + 10_000);
    await s.turn();
    expect(s.route('primary').cache?.condition).toBe('expired');
    await s.turn('disabled', 'none');
    expect(s.route('primary').price?.mode).toBe('disabled');
    expect(s.delegate.mock.calls.at(-1)?.[2]?.cacheRetention).toBe('none');
    s.delegate.mockReturnValueOnce(
      events({
        type: 'done',
        reason: 'stop',
        message: message({ responseModel: 'other' }),
      }),
    );
    await s.turn();
    expect(s.snapshot().loss).toBeUndefined();
    await s.turn();
    expect(s.route('primary').cache?.condition).toBe('cold');
    expect(s.snapshot().input.continuing).toBe(false);
  });

  it.each(['reset', 'branch', 'policy', 'abort', 'failed'])(
    'ignores a terminal generation after %s',
    async (change) => {
      const s = fixture();
      const controller = new AbortController();
      const record = vi.fn();
      Object.assign(s.actions, { beginReplay: () => record });
      s.delegate.mockImplementationOnce(() => {
        if (change === 'reset') required(s.state.resetProviderLearning)();
        if (change === 'branch') s.native.branch = ['sibling'];
        if (change === 'policy') s.config.sessionPolicy = { stability: false };
        if (change === 'abort') controller.abort();
        return change === 'failed'
          ? failure()
          : events({ type: 'done', reason: 'stop', message: message() });
      });
      if (change === 'failed') s.delegate.mockReturnValueOnce(failure());
      const context = userContext();
      const { result } = await consume(s.stream(context, controller.signal));
      if (change === 'abort') expect(result.stopReason).toBe('aborted');
      if (change === 'failed') expect(result.stopReason).toBe('error');
      expect(record).not.toHaveBeenCalled();
      s.native.branch = ['root'];
      delete s.config.sessionPolicy;
      s.history.messages.push(...context.messages, message());
      await s.turn();
      expect(s.route('primary').cache?.condition).toBe('cold');
      expect(s.snapshot().input.dwellRequests).toBe(0);
    },
  );
});

describe('matrix and dispatch boundaries', () => {
  it.each(['table', 'shadow', 'auto'] as const)(
    'respects symmetric own-history in %s for pins, older history and explicit fallbacks',
    async (engine) => {
      const s = fixture(engine);
      s.modelsByName.alias = { model: 'test/deep', requiresOwnHistory: true };
      s.state.pinnedTierByProfile.balanced = 'high';
      s.history.messages.push(message({ model: 'small' }));
      expect((await s.turn()).stopReason).toBe('error');
      s.history.messages.splice(0);
      expect((await s.turn()).model).toBe('deep');
      expect((await s.turn()).model).toBe('deep');
      s.state.pinnedTierByProfile.balanced = 'medium';
      expect((await s.turn()).stopReason).toBe('error');
      s.history.messages.push(message());
      expect((await s.turn()).stopReason).toBe('error');
      s.history.messages.splice(0);
      s.history.messages.push(message());
      required(s.profile.medium).fallbacks = ['test/deep'];
      s.delegate.mockReturnValueOnce(failure());
      expect((await s.turn()).stopReason).toBe('error');
      expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
        'deep',
        'deep',
        'primary',
      ]);
    },
  );

  it.each(['excluded', 'recovery-only', 'credits', 'unpriced'] as const)(
    'removes %s before baseline, pins and explicit retries; never escapes to another tier',
    async (reason) => {
      const s = fixture();
      s.profile.coldCreditCapUsd = 0;
      const restriction =
        reason === 'excluded' || reason === 'recovery-only'
          ? { autoUse: { balanced: reason } }
          : { billing: 'credits' as const };
      if (reason === 'unpriced')
        for (const target of s.models) target.cost.input = 0;
      s.modelsByName.alias = { model: 'test/primary', ...restriction };
      s.modelsByName.alt = { model: 'test/fallback', ...restriction };
      s.state.pinnedTierByProfile.balanced = 'medium';
      expect((await s.turn()).stopReason).toBe('error');
      delete s.state.pinnedTierByProfile.balanced;
      s.config.maxSessionBudget = 0;
      expect((await s.turn()).model).toBe('small');
      expect(
        s
          .snapshot()
          .input.candidates.every((candidate) => candidate.tier !== 'medium'),
      ).toBe(true);
      expect(s.classify).not.toHaveBeenCalled();
      delete s.modelsByName.alias;
      s.delegate.mockReturnValueOnce(failure());
      expect((await s.turn()).stopReason).toBe('error');
      expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
        'small',
        'primary',
      ]);
    },
  );

  it('fails closed if a Table-only fallback becomes excluded before binding a reuse', () => {
    const {
      profile,
      config,
      modelsByName,
      registry,
      history: context,
      native,
    } = fixture();
    const ticket = createProviderLearning().begin({
      config,
      policy: 'one',
      identity: native,
      context,
      nowMs: 0,
    });
    const economics = createRequestEconomics({
      config,
      profile,
      ticket,
      context,
      contextTokens: 1,
      engine: 'auto',
      find: registry.find,
    });
    const matrix = buildRouteMatrix(profile, economics.find, false, 1);
    const plan = required(
      matrix.plans.find((entry) => entry.tier === 'medium'),
    );
    const decision = decisionForPair(
      'balanced',
      required(plan.attempts[1]),
      'continuation',
    );
    const table = { plan, decision };
    const reuse = () =>
      bindEngine({
        engine: 'auto',
        mode: 'balanced',
        config,
        profile,
        matrix,
        table,
        advised: table,
        ticket,
        economics,
        bypass: 'reuse',
        continuing: false,
        progressAllowed: false,
        decisionFor: vi.fn(),
      });
    expect(reuse().decision.targetLabel).toBe('test/fallback');
    required(modelsByName.backup).autoUse = { balanced: 'excluded' };
    expect(reuse).toThrow('No eligible engine route: excluded.');
  });

  it('does not transfer Auto-only restrictions to live Shadow dispatch', async () => {
    const s = fixture('shadow');
    required(s.modelsByName.primary).autoUse = { balanced: 'excluded' };
    s.state.pinnedTierByProfile.balanced = 'medium';
    expect((await s.turn()).model).toBe('primary');
    expect(s.snapshot().result.shadow).toEqual({
      proposedId: s.route('primary').id,
      reason: 'excluded',
    });
  });

  it.each([
    'history',
    'excluded',
    'price',
    'identity',
    'mode',
    'config',
  ] as const)(
    'rechecks %s before the next explicit attempt following a failed delegate',
    async (boundary) => {
      const s = fixture();
      s.history.messages.push(message());
      s.state.pinnedTierByProfile.balanced = 'medium';
      s.profile.coldCreditCapUsd = 0;
      s.delegate.mockImplementationOnce(() => {
        const backup = required(s.modelsByName.backup);
        if (boundary === 'history') backup.requiresOwnHistory = true;
        if (boundary === 'excluded') backup.autoUse = { balanced: 'excluded' };
        if (boundary === 'price') backup.billing = 'credits';
        if (boundary === 'identity')
          s.registry.find = (_provider, id) => model(id, { provider: 'other' });
        if (boundary === 'mode') s.state.modeOverride = 'cost';
        if (boundary === 'config')
          s.state.currentConfig = structuredClone(s.config);
        return failure();
      });
      expect((await s.turn()).stopReason).not.toBe('stop');
      expect(s.delegate).toHaveBeenCalledOnce();
    },
  );

  it('rechecks the primary at the dispatch boundary and admits only an explicit permitted fallback', async () => {
    const s = fixture();
    s.actions.beginRequest.mockReturnValue(({ stage }) => {
      if (stage === 'generating')
        required(s.modelsByName.primary).autoUse = { balanced: 'excluded' };
    });
    expect((await s.turn()).model).toBe('fallback');
    expect(s.delegate).toHaveBeenCalledOnce();
    expect(s.decision().thinking).toBe('low');
  });

  it('learns the actual fallback effort, drops ballots on substitution and respects quota on the next matrix', async () => {
    const s = fixture();
    await s.turn();
    s.answer.tier = 'high';
    s.delegate.mockReturnValueOnce(
      events({
        type: 'error',
        reason: 'error',
        error: message({ stopReason: 'error', errorMessage: '503 capacity' }),
      }),
    );
    expect((await s.turn()).model).toBe('fallback');
    expect(s.decision()).toMatchObject({
      isFallback: true,
      thinking: 'low',
      generation: { delegatedThinking: 'low', attempts: 2 },
    });
    expect(s.snapshot().result.servedId).toBe(s.route('primary').id);
    expect(s.snapshot().result.reason).toBe('votes');
    expect(s.delegate.mock.calls.at(-1)?.[2]?.reasoning).toBe('low');
    await s.turn();
    expect(s.snapshot().input.votes).toBeUndefined();
    expect(
      s.snapshot().routes.some((route) => route.pair.model === 'test/primary'),
    ).toBe(false);
    expect(s.route('fallback')).toMatchObject({
      pair: { thinking: 'low' },
      cache: { condition: 'recent', readTokens: 1 },
    });
    expect(s.snapshot().input.incumbentId).toBe(s.route('fallback').id);
    expect(s.snapshot().input.dwellRequests).toBe(1);
  });

  it('prices evidence only within one comparable series and applies the configured return rule', async () => {
    const s = fixture();
    const primary = required(s.modelsByName.primary);
    const small = required(s.modelsByName.small);
    const sample = {
      score: 2,
      date: '2025-01-01',
      source: 'local' as const,
      confidence: 1,
      outputScale: 2,
    };
    primary.capability = undefined;
    small.capability = undefined;
    primary.evidence = { medium: sample };
    small.evidence = { low: { ...sample, score: 1, outputScale: 6 } };
    primary.cache = { mode: 'explicit', lookbackRequests: 0 };
    s.profile.switchPolicy = { returnRule: 'apply' };
    const reply = message();
    Object.assign(reply.usage, {
      cacheWrite: 100,
      input: 1,
      output: 10,
      totalTokens: 111,
    });
    s.delegate.mockReturnValueOnce(
      events({ type: 'done', reason: 'stop', message: reply }),
    );
    await s.turn();
    await s.turn();
    const comparison = required(s.route('small').comparison);
    const target = required(
      s.snapshot().input.candidates.find((c) => c.id === s.route('small').id),
    );
    expect(target.horizonUpperUsd).toBe(comparison.appliedSwitchUsd);
    expect(target.horizonDeltaUsd).toBe(
      comparison.appliedSwitchUsd - comparison.stay.lowerUsd,
    );
    expect(comparison.stay.outputTokens).toBe(10);
    expect(comparison.move.outputTokens).toBe(30);
    expect(comparison.returnPenaltyUsd).toBeGreaterThan(0);
    expect(comparison.appliedSwitchUsd).toBeCloseTo(
      comparison.move.upperUsd + required(comparison.returnPenaltyUsd),
      10,
    );
  });

  it.each(['physical', 'virtual'])(
    'admits a %s target under recovery-only on an actual repeated failure',
    async (kind) => {
      const s = fixture();
      s.profile.baselineTier = 'low';
      if (kind === 'virtual') {
        required(s.registry.find('test', 'primary')).api = 'pi-virtual';
        s.modelsByName.other = {
          model: 'other/physical',
          autoUse: { balanced: 'recovery-only' },
        };
      } else
        required(s.modelsByName.primary).autoUse = {
          balanced: 'recovery-only',
        };
      delete required(s.profile.medium).fallbacks;
      const context = userContext();
      for (const [index, toolName] of ['read', 'edit', 'read'].entries())
        context.messages.push({
          role: 'toolResult',
          toolName,
          toolCallId: String(index),
          isError: toolName === 'read',
          timestamp: index + 2,
          content: [{ type: 'text', text: 'same failure' }],
        });
      const { result } = await consume(s.stream(context));
      expect(result.model).toBe('primary');
      expect(s.decision().reasonCode).toBe('escalation');
      expect(s.snapshot().input.bypass).toBe('recovery');
      expect(s.classify).not.toHaveBeenCalled();
    },
  );

  it('preserves signed Google history even on an invalid continuation and refuses an excluded signed model', async () => {
    const s = fixture();
    const context = userContext();
    context.messages.push(
      message({
        api: 'google-generative-ai',
        model: 'small',
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'signed',
            name: 'read',
            arguments: {},
            thoughtSignature: 'local',
          },
        ],
      }),
      {
        role: 'toolResult',
        toolName: 'read',
        toolCallId: 'signed',
        content: [],
        isError: false,
        timestamp: 2,
      },
    );
    expect((await consume(s.stream(context))).result.model).toBe('small');
    expect(s.snapshot().input.bypass).toBe('native');
    required(s.modelsByName.small).autoUse = { balanced: 'excluded' };
    expect((await consume(s.stream(context))).result.stopReason).toBe('error');
    expect(s.delegate).toHaveBeenCalledOnce();
    expect(s.classify).not.toHaveBeenCalled();
  });
});

const reviewLoop = (
  engine: RoutingEngine = 'auto',
  usage?: ReturnType<typeof message>['usage'],
) => {
  const s = fixture(engine);
  required(s.config.advisor).reviewEveryRequests = 2;
  s.history.messages.push(...userContext().messages);
  s.delegate.mockImplementation((target) =>
    events({
      type: 'done',
      reason: 'toolUse',
      message: message({
        model: target.id,
        ...(usage ? { usage } : {}),
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            name: 'read',
            id: `id-${s.history.messages.length}`,
            arguments: {},
          },
        ],
      }),
    }),
  );
  const advance = async () => {
    const id = `id-${s.history.messages.length}`;
    const { result } = await consume(s.stream(s.history));
    if (result.stopReason === 'toolUse')
      s.history.messages.push(result, {
        role: 'toolResult',
        toolName: 'read',
        toolCallId: id,
        content: [{ type: 'text', text: 'evidence' }],
        isError: false,
        timestamp: s.history.messages.length + 2,
      });
    return result;
  };
  return { ...s, advance };
};

describe('background review movement', () => {
  it('captures one selector input per completed generation, not reviews or retries', async () => {
    const s = reviewLoop();
    const recorder = routerReplay.createRecorder();
    Object.assign(s.actions, {
      beginReplay: () => (decision: RoutingDecision) =>
        recorder.record(decision.engine, decision),
    });
    await s.advance();
    s.delegate.mockReturnValueOnce(failure());
    await s.advance();
    await s.waitForReviews(1);
    await s.advance();
    expect(s.delegate).toHaveBeenCalledTimes(4);
    expect(s.classify).toHaveBeenCalledTimes(2);
    const replay = routerReplay.compare(recorder.encode());
    expect(replay.steps.map((step) => step.matchesRecorded)).toEqual([
      true,
      true,
      true,
    ]);
    expect(replay.steps[1]?.interventions.fallback).toBe(true);
    const records = s.actions.recordDebugDecision.mock.calls.map(([entry]) =>
      snapshotDecision(entry),
    );
    expect(aggregateDecisions(records)).toMatchObject({
      decisions: 3,
      reviews: 1,
      classifier: { operations: 2 },
      generation: { multipleAttempts: 1 },
    });
  });

  it.each(['auto', 'shadow'] as const)(
    'keeps a cost-held Table fallback out of %s ranking after the learning prefix changes',
    async (engine) => {
      const s = reviewLoop(engine);
      const backup = required(s.modelsByName.backup);
      backup.capability = { low: 3 };
      backup.billing = 'plan';
      s.delegate.mockReturnValueOnce(failure());
      expect((await s.advance()).model).toBe('fallback');
      s.answer.tier = 'high';
      const advanceFenced = async () => {
        // A different native reply digest fences learning without changing the
        // validated tool call or the earlier context sent for review.
        const reply = required(s.history.messages.at(-2));
        reply.timestamp++;
        const served = await s.advance();
        const { input } = s.snapshot();
        expect(input.continuing).toBe(false);
        expect(input.dwellRequests).toBe(0);
        expect(input.votes).toBeUndefined();
        expect(input.incumbentId).toBeUndefined();
        return {
          input,
          served,
          baseline: replayDecision(s.decision()).step.baseline,
        };
      };
      const reuse = await advanceFenced();
      expect(reuse.served.model).toBe('fallback');
      expect(reuse.input.bypass).toBe('reuse');
      expect(reuse.baseline.reason).toBe('bypass');
      await s.waitForReviews(1);
      const fresh = await advanceFenced();
      expect(fresh.served.model).toBe(
        engine === 'shadow' ? 'fallback' : 'deep',
      );
      expect((fresh.baseline.shadow ?? fresh.baseline).servedTier).toBe('high');
      if (engine === 'shadow')
        expect(s.decision().switchCost?.reason).toBe('cost-held');
      for (const { input } of [reuse, fresh]) {
        expect(input.fallbackIncumbent?.id).toBe(input.tableId);
        expect(input.candidates.map((c) => c.id)).toContain(
          s.route('primary').id,
        );
      }
    },
  );

  it('reuses the held fallback across reviews without adding votes or retrying the primary', async () => {
    const s = reviewLoop();
    s.delegate.mockReturnValueOnce(failure());
    expect((await s.advance()).model).toBe('fallback');
    s.answer.tier = 'high';
    for (const count of [1, 2]) {
      expect((await s.advance()).model).toBe('fallback');
      await s.waitForReviews(count);
      const { input, result } = s.snapshot();
      expect(input).toMatchObject({
        bypass: 'reuse',
        tableId: input.incumbentId,
        dwellRequests: count * 2 - 1,
      });
      expect(input.fallbackIncumbent?.id).toBe(s.route('fallback').id);
      expect(result.votes?.auto?.count).toBe(count === 1 ? undefined : 1);
      expect(replayDecision(s.decision()).step.baseline.servedTier).toBe(
        'medium',
      );
      expect((await s.advance()).model).toBe(count === 1 ? 'fallback' : 'deep');
      expect(replayDecision(s.decision()).step.baseline.reason).toBe(
        count === 1 ? 'votes' : 'ranked',
      );
    }
    expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
      'primary',
      'fallback',
      'fallback',
      'fallback',
      'fallback',
      'deep',
    ]);
  });

  it('uses one vote per accepted review, preserves it on reuse, and counts generation dwell instead of reviews', async () => {
    const s = reviewLoop();
    expect((await s.advance()).model).toBe('primary');
    s.answer.tier = 'high';
    await s.advance();
    await s.waitForReviews(1);
    expect((await s.advance()).model).toBe('primary');
    expect(s.snapshot().input.dwellRequests).toBe(2);
    expect(s.snapshot().result.reason).toBe('votes');
    const votes = s.snapshot().result.votes;
    expect(votes?.auto?.count).toBe(1);
    await s.advance();
    await s.waitForReviews(2);
    expect(s.snapshot().input.advice).toBeUndefined();
    expect(s.snapshot().result.votes).toEqual(votes);
    expect((await s.advance()).model).toBe('deep');
    expect(s.snapshot().input.dwellRequests).toBe(4);
    expect(s.snapshot().result.votes?.auto).toBeUndefined();
    expect(s.classify).toHaveBeenCalledTimes(3);
    expect(s.delegate).toHaveBeenCalledTimes(5);
  });

  it('does not use an earlier review phase as progress after newer tool evidence', async () => {
    const s = reviewLoop();
    s.profile.switchPolicy = { minDwellRequests: 0, downgradeVotes: 1 };
    s.answer.tier = 'high';
    await s.advance();
    s.answer.tier = 'low';
    s.answer.phase = 'report';
    await s.advance();
    await s.waitForReviews(1);
    expect((await s.advance()).model).toBe('deep');
    const { input, result } = s.snapshot();
    expect(input.advice?.semanticProgress).toBe(false);
    expect(input.advice?.shortWork).toBeUndefined();
    expect(
      input.candidates.every(
        (candidate) => candidate.shortDeltaUsd === undefined,
      ),
    ).toBe(true);
    expect(result.reason).toBe('progress');
  });

  it.each(['fallback', 'failure', 'reset'] as const)(
    'discards a review after %s rather than authorizing a later move',
    async (outcome) => {
      const s = reviewLoop();
      await s.advance();
      s.answer.tier = 'high';
      s.answer.confidence = 0.99;
      if (outcome !== 'reset') s.delegate.mockReturnValueOnce(failure());
      if (outcome === 'failure') s.delegate.mockReturnValueOnce(failure());
      const second = await s.advance();
      if (outcome === 'failure') expect(second.stopReason).toBe('error');
      else await s.waitForReviews(1);
      if (outcome === 'reset') required(s.state.resetProviderLearning)();
      expect((await s.advance()).model).toBe(
        outcome === 'fallback' ? 'fallback' : 'primary',
      );
      expect(s.snapshot().input.advice).toBeUndefined();
      expect(s.classify).toHaveBeenCalledTimes(2);
    },
  );
});

it('honors observed cache misses under the cold credit cap during an effort-stepped native loop', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const usage = { ...message().usage, input: 100, output: 0, totalTokens: 100 };
  const s = reviewLoop('auto', usage);
  s.config.advisor = undefined;
  s.history.messages.splice(0, 1, ...userContext('a').messages);
  s.profile.coldCreditCapUsd = 0.00005;
  Object.assign(required(s.modelsByName.primary), {
    billing: 'credits',
    effortCacheSharing: 'shared',
  });
  s.state.takeQueuedEffort = vi.fn().mockReturnValueOnce('up');

  for (let index = 0; index < 4; index++) {
    expect((await s.advance()).model).toBe('primary');
    expect(s.delegate.mock.calls.at(-1)?.[2]?.reasoning).toBe('high');
  }
  expect((await s.advance()).model).toBe('fallback');
  expect(s.delegate.mock.calls.at(-1)?.[2]?.reasoning).toBe('low');
  expect(
    s.snapshot().routes.some(({ pair }) => pair.model === 'test/primary'),
  ).toBe(false);
  expect(s.classify).not.toHaveBeenCalled();
});

it.each(['short', 'long'] as const)(
  'uses the %s Anthropic write tariff for cold credit admission',
  async (retention) => {
    const s = fixture();
    s.config.advisor = undefined;
    const primary = required(
      s.models.find((target) => target.id === 'primary'),
    );
    primary.api = 'anthropic-messages';
    Object.assign(required(s.modelsByName.primary), {
      billing: 'credits',
      cache: { mode: 'explicit' },
    });
    // 100 prompt tokens × $5/M short or $8/M for a one-hour write.
    s.profile.coldCreditCapUsd = 0.00065;
    const result = await s.turn('a'.repeat(400), retention);
    expect(result.model).toBe(retention === 'short' ? 'primary' : 'fallback');
  },
);

it('reprices a warm credit target after its TTL expires before final dispatch', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const s = fixture();
  s.state.pinnedTierByProfile.balanced = 'medium';
  s.profile.coldCreditCapUsd = 0.00005;
  required(s.modelsByName.primary).billing = 'credits';
  expect((await s.turn('a')).model).toBe('primary');
  s.actions.beginRequest.mockReturnValue(({ stage }) => {
    if (stage === 'selected') vi.setSystemTime(Date.now() + 10_000);
  });
  expect((await s.turn('a'.repeat(400))).model).toBe('fallback');
  expect(s.route('primary').cache?.condition).toBe('recent');
  expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
    'primary',
    'fallback',
  ]);
  expect(s.decision().generation?.attempts).toBe(1);
});

it('rejects advice if a new ranked cell appears during the sole classifier operation', async () => {
  const s = fixture();
  required(s.modelsByName.small).capability = { low: 3 };
  const small = required(s.models.find((model) => model.id === 'small'));
  small.input = ['image'];
  const classify = required(s.classify.getMockImplementation());
  s.classify.mockImplementationOnce(async (...args) => {
    small.input = ['text'];
    return classify(...args);
  });
  expect((await s.turn()).model).toBe('primary');
  expect(s.decision().advisor).toBe('classifier-fallback');
  expect(s.classify).toHaveBeenCalledOnce();
  expect(s.snapshot().input.advice).toBeUndefined();
});
