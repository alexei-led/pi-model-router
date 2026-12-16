import {
  type AssistantMessage,
  type Context,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeConfig } from './config';
import { snapshotDecision } from './state';
import {
  consume,
  events,
  failure,
  message,
  model,
  required,
} from './test/fixtures';
import { enableAdvisors, setup, userContext } from './test/provider-harness';

const toolCall = (target: string, id: string) =>
  message({
    model: target,
    stopReason: 'toolUse',
    content: [{ type: 'toolCall', name: 'read', id, arguments: {} }],
  });

const appendResult = (context: Context, reply: AssistantMessage) => {
  const call = required(reply.content.find((part) => part.type === 'toolCall'));
  context.messages.push(reply, {
    role: 'toolResult',
    toolName: call.name,
    toolCallId: call.id,
    content: [{ type: 'text', text: 'contents' }],
    isError: false,
    timestamp: context.messages.length + 1,
  });
};

const fixture = (fallbacks = ['test/fallback'], advisedTier = 'high') => {
  const s = setup();
  const native = { owner: 'owner', branch: ['root'] };
  Object.assign(required(s.state.lastExtensionContext).sessionManager, {
    getSessionId: () => native.owner,
    getBranch: () => native.branch.map((id) => ({ id, type: 'message' })),
  });
  s.models.push(model('deep'));
  s.state.currentConfig = normalizeConfig({
    profiles: {
      balanced: {
        activityPreset: 'off',
        medium: { model: 'test/primary', thinking: 'low' },
        high: { model: 'test/deep', thinking: 'medium', fallbacks },
      },
    },
  }).config;
  enableAdvisors(s, advisedTier);
  required(s.state.currentConfig.advisor).reviewEveryRequests = 3;
  const advance = async (context: Context) => {
    const { result } = await consume(s.stream(context));
    appendResult(context, result);
    return required(s.state.lastDecision);
  };
  s.delegate.mockImplementation((target, context) =>
    events({
      type: 'done',
      reason: 'toolUse',
      message: toolCall(target.id, String(context.messages.length)),
    }),
  );
  return { ...s, native, advance };
};

const busy = () =>
  events({
    type: 'error',
    reason: 'error',
    error: message({ stopReason: 'error', errorMessage: '503 busy' }),
  });

describe('continuation after a provider hold expires', () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ['maxthink', 'medium'],
    ['morethink', 'high'],
    ['queue', 'low'],
    ['unkeyed', 'medium'],
  ])(
    'keeps the exact %s fallback and review cadence',
    async (control, effort) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const s = fixture(undefined, control === 'maxthink' ? 'medium' : 'high');
      if (control === 'queue') s.state.takeQueuedEffort = () => 'down';
      const context = userContext(`${control} implement`);
      s.delegate.mockReturnValueOnce(busy());
      expect(await s.advance(context)).toMatchObject({
        tier: 'high',
        targetModelId: 'fallback',
        thinking: effort,
      });
      const held = await s.advance(context);
      expect(held.reuse).toBe('continuation');
      expect(s.state.getActiveHolds?.()).toHaveLength(1);
      vi.setSystemTime(Date.now() + 16_000);
      expect(s.state.getActiveHolds?.()).toEqual([]);
      const released = await s.advance(context);
      expect(released).toMatchObject({
        reuse: 'continuation',
        tier: 'high',
        targetModelId: 'fallback',
        thinking: effort,
        engine: { input: { continuing: true, dwellRequests: 2 } },
      });
      expect(released.promptControl).toEqual(held.promptControl);
      if (control === 'unkeyed') await s.waitForReviews(1);
      else expect(released.promptControl?.outcome).toBe('applied');
      expect(s.registry.classify).toHaveBeenCalledTimes(
        control === 'unkeyed' ? 2 : 1,
      );
    },
  );

  it.each([
    ['maxthink', 'medium'],
    ['morethink', 'high'],
    ['lessthink', 'low'],
    ['queue', 'low'],
    ['unkeyed', 'medium'],
    ['override', 'medium'],
  ])(
    'keeps only the surviving %s attempt when one hold replaces another',
    async (control, effort) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const s = fixture(
        ['test/small', 'test/fallback'],
        control === 'maxthink' ? 'medium' : 'high',
      );
      required(s.state.currentConfig.advisor).reviewEveryRequests = 0;
      s.delegate.mockReturnValueOnce(busy());
      await s.advance(userContext('maxthink first'));
      vi.setSystemTime(Date.now() + 8_000);
      if (control === 'queue') s.state.takeQueuedEffort = () => 'down';
      if (control === 'override')
        s.state.thinkingByProfile.balanced = { high: 'medium' };
      const keyword = control === 'override' ? 'morethink' : control;
      const context = userContext(`${keyword} next`, 2);
      s.delegate.mockReturnValueOnce(busy());
      const initial = await s.advance(context);
      expect(initial).toMatchObject({
        targetModelId: 'fallback',
        thinking: effort,
      });
      expect(s.state.getActiveHolds?.()).toHaveLength(2);

      // [small, fallback] becomes [deep, fallback], then all three return.
      for (const dwell of [1, 2]) {
        vi.setSystemTime(Date.now() + 8_000);
        expect(s.state.getActiveHolds?.()).toHaveLength(2 - dwell);
        const next = await s.advance(context);
        expect(next).toMatchObject({
          reuse: 'continuation',
          tier: 'high',
          targetModelId: 'fallback',
          thinking: effort,
          engine: { input: { continuing: true, dwellRequests: dwell } },
        });
        expect(next.promptControl).toEqual(initial.promptControl);
      }
      s.delegate.mockReturnValueOnce(failure());
      expect((await consume(s.stream(context))).result.stopReason).toBe(
        'error',
      );
      expect(
        s.delegate.mock.calls
          .slice(2)
          .map(([target, , options]) => [target.id, options?.reasoning]),
      ).toEqual([
        ['small', effort],
        ['fallback', effort],
        ['fallback', effort],
        ['fallback', effort],
        ['fallback', effort],
      ]);
    },
  );

  it.each([
    ['table', 'high', 'confirm'],
    ['shadow', 'high', 'confirm'],
    ['auto', 'high', 'confirm'],
    ['shadow', 'medium', 'retain'],
    ['auto', 'medium', 'retain'],
    ['table', 'medium', 'move'],
  ] as const)(
    '%s review of %s can %s without restoring a released retry to the incumbent',
    async (engine, tier, outcome) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const s = fixture(['test/small', 'test/fallback'], tier);
      const profile = required(s.state.currentConfig.profiles.balanced);
      profile.engine = engine;
      profile.medium = { model: 'test/small', thinking: 'low' };
      if (outcome === 'retain') {
        profile.switchPolicy = { stability: true };
        s.state.currentConfig.models = {
          deep: { model: 'test/deep', capability: { medium: 3 } },
        };
      }
      required(s.state.currentConfig.advisor).reviewEveryRequests = 1;

      // Put only the middle attempt on hold before starting the high loop.
      s.state.pinnedTierByProfile.balanced = 'medium';
      s.delegate.mockReturnValueOnce(busy());
      expect((await consume(s.stream(userContext()))).result.stopReason).toBe(
        'error',
      );
      delete s.state.pinnedTierByProfile.balanced;
      expect(s.state.getActiveHolds?.()).toMatchObject([
        { scope: 'test/small' },
      ]);
      const context = userContext('next', 2);
      expect((await s.advance(context)).targetModelId).toBe('deep');
      vi.setSystemTime(Date.now() + 16_000);
      expect(s.state.getActiveHolds?.()).toEqual([]);
      expect((await s.advance(context)).reuse).toBe('continuation');
      await s.waitForReviews(1);

      s.delegate.mockClear();
      if (outcome !== 'move') s.delegate.mockReturnValueOnce(failure());
      const reviewed = await s.advance(context);
      expect(reviewed.adviceSource).toBe('review');
      const { input, result } = required(reviewed.engine);
      expect(input.advice?.tier).toBe(tier);
      if (outcome === 'retain') {
        expect(input.tableId).not.toBe(input.incumbentId);
        expect(result.servedId).toBe(input.incumbentId);
        expect(result.shadow ?? result).toMatchObject({
          reason: 'ranked',
          servedId: input.incumbentId,
        });
      }
      expect(
        s.delegate.mock.calls.map(([target, , options]) => [
          target.id,
          options?.reasoning,
        ]),
      ).toEqual(
        outcome === 'move'
          ? [['small', 'low']]
          : [
              ['deep', 'medium'],
              ['fallback', 'medium'],
            ],
      );
      if (outcome === 'move') {
        await s.waitForReviews(2);
        expect(await s.advance(context)).toMatchObject({
          adviceSource: 'review',
          tier: 'medium',
        });
      }
    },
  );

  it('reviews the retained primary instead of a newly released model', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const s = fixture(['test/small', 'test/fallback']);
    s.delegate.mockReturnValueOnce(busy());
    await s.advance(userContext('first'));
    const context = userContext('next', 2);
    expect((await s.advance(context)).targetModelId).toBe('small');
    vi.setSystemTime(Date.now() + 16_000);
    await s.advance(context);
    await s.advance(context);
    await s.waitForReviews(1);
    const review = required(vi.mocked(s.registry.classify).mock.calls.at(-1));
    expect(Object.keys(required(review[1].questions.route).criteria)).toContain(
      'high|test%2Fsmall|medium',
    );
    expect(await s.advance(context)).toMatchObject({
      adviceSource: 'review',
      targetModelId: 'small',
      thinking: 'medium',
    });
  });

  it('retains the ordered stepped retries but not a released fallback through successive holds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const s = fixture([
      'test/small',
      'test/fallback',
      'test/next',
      'test/last',
    ]);
    s.models.push(model('next'), model('last', { reasoning: false }));
    s.delegate.mockReturnValueOnce(busy()).mockReturnValueOnce(busy());
    await s.advance(userContext('first'));
    vi.setSystemTime(Date.now() + 8_000);
    const context = userContext('morethink next', 2);
    s.delegate.mockReturnValueOnce(busy());
    expect((await s.advance(context)).targetModelId).toBe('next');
    vi.setSystemTime(Date.now() + 8_000);
    s.delegate.mockReturnValueOnce(busy());
    expect(await s.advance(context)).toMatchObject({
      reuse: 'continuation',
      targetModelId: 'last',
      thinking: 'off',
    });
    vi.setSystemTime(Date.now() + 8_000);
    expect((await s.advance(context)).reuse).toBe('continuation');
    vi.setSystemTime(Date.now() + 8_000);
    s.delegate.mockReturnValueOnce(failure());
    expect((await consume(s.stream(context))).result.stopReason).toBe('error');
    expect(
      s.delegate.mock.calls
        .slice(3)
        .map(([target, , options]) => [target.id, options?.reasoning]),
    ).toEqual([
      ['fallback', 'high'],
      ['next', 'high'],
      ['next', 'high'],
      ['last', undefined],
      ['last', undefined],
      ['last', undefined],
    ]);
  });

  it('does not add an expired fallback to the retry list of a turn that began on hold', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const s = fixture(['test/small', 'test/fallback']);
    s.delegate.mockReturnValueOnce(busy()).mockReturnValueOnce(busy());
    await s.advance(userContext('first'));
    const context = userContext('morethink next', 2);
    expect((await s.advance(context)).targetModelId).toBe('fallback');
    vi.setSystemTime(Date.now() + 16_000);
    expect((await s.advance(context)).reuse).toBe('continuation');
    s.delegate.mockReturnValueOnce(failure());
    expect((await consume(s.stream(context))).result.stopReason).toBe('error');
    expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
      'deep',
      'small',
      'fallback',
      'fallback',
      'fallback',
      'fallback',
    ]);
  });

  it.each(['config', 'effort', 'input', 'retry effort'])(
    'rejects a changed %s at expiry instead of recovering an old control',
    async (change) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const s = fixture(['test/fallback', 'test/small']);
      s.delegate.mockReturnValueOnce(busy());
      const context = userContext('morethink work');
      await s.advance(context);
      expect((await s.advance(context)).reuse).toBe('continuation');
      vi.setSystemTime(Date.now() + 16_000);
      if (change === 'config')
        required(s.state.currentConfig.profiles.balanced?.high).fallbacks = [
          'test/fallback',
        ];
      if (change === 'effort') required(s.models[1]).reasoning = false;
      if (change === 'input') required(s.models[1]).input = ['image'];
      if (change === 'retry effort') required(s.models[2]).reasoning = false;
      expect(await s.advance(context)).toMatchObject({
        tier: 'medium',
        reasonCode: 'baseline',
      });
    },
  );
});

const streamingReply = async (s: ReturnType<typeof fixture>) => {
  const context = userContext();
  const controller = new AbortController();
  const replay = vi.fn();
  Object.assign(s.actions, { beginReplay: () => replay });
  const delegate = createAssistantMessageEventStream();
  s.delegate.mockReturnValueOnce(delegate);
  const routed = s.stream(context, controller.signal);
  delegate.push({
    type: 'text_delta',
    contentIndex: 0,
    delta: 'answer',
    partial: message({ model: 'deep', stopReason: 'pending' }),
  });
  const first = await routed[Symbol.asyncIterator]().next();
  expect(first).toMatchObject({ done: false, value: { type: 'text_delta' } });
  expect(s.state.lastDecision).toMatchObject({
    tier: 'high',
    advisor: 'classifier',
  });
  const finish = async () => {
    const reply = toolCall('deep', 'streamed');
    delegate.push({ type: 'done', reason: 'toolUse', message: reply });
    delegate.end();
    const result = await routed.result();
    appendResult(context, reply);
    return result;
  };
  const fail = () => {
    delegate.push({
      type: 'error',
      reason: 'error',
      error: message({ model: 'deep', stopReason: 'error' }),
    });
    delegate.end();
    return routed.result();
  };
  return { context, controller, replay, finish, fail };
};

describe('completion while controls change during streaming', () => {
  it.each(['mode', 'engine', 'effort', 'pin', 'budget'])(
    'keeps the physical reply but applies the new %s on the next tool request',
    async (change) => {
      const s = fixture();
      const { context, replay, finish } = await streamingReply(s);
      if (change === 'mode') s.state.modeOverride = 'quality';
      if (change === 'engine') {
        s.state.engineOverride = 'shadow';
        s.state.engineRevision = 1;
        required(s.state.resetProviderLearning)();
        // The native engine setter also snapshots the in-flight decision.
        s.state.lastDecision = snapshotDecision(required(s.state.lastDecision));
      }
      if (change === 'effort')
        s.state.thinkingByProfile.balanced = { high: 'low' };
      if (change === 'pin') s.state.pinnedTierByProfile.balanced = 'medium';
      if (change === 'budget') s.state.currentConfig.maxSessionBudget = 0.001;
      expect((await finish()).stopReason).toBe('toolUse');
      expect(replay).not.toHaveBeenCalled();
      expect(s.state.lastDecision).toMatchObject({
        tier: 'high',
        targetModelId: 'deep',
        generation: { attempts: 1 },
      });
      // Require the actual continuation record, not just the status-line fallback.
      s.state.lastDecision = undefined;
      const next = await s.advance(context);
      expect(next.reuse).toBeUndefined();
      expect(next.engine?.input).toMatchObject({
        engine: change === 'engine' ? 'shadow' : 'table',
        continuing: false,
        dwellRequests: 0,
      });
      expect(next.engine?.input.votes).toBeUndefined();
      if (change === 'pin' || change === 'budget') {
        expect(next.tier).toBe('medium');
      } else {
        expect(next).toMatchObject({
          reasonCode: 'continuation',
          tier: 'high',
          targetModelId: 'deep',
          thinking:
            change === 'mode' ? 'high' : change === 'effort' ? 'low' : 'medium',
        });
      }
      expect(s.registry.classify).toHaveBeenCalledOnce();
      expect(replay).toHaveBeenCalledOnce();
    },
  );

  it('does not supersede a valid stream with a pre-cancelled dispatch', async () => {
    const s = fixture();
    const { context, replay, finish } = await streamingReply(s);
    const cancelled = await consume(
      s.stream(userContext(), AbortSignal.abort()),
    );
    expect(cancelled.result.stopReason).toBe('aborted');
    await finish();
    expect(replay).toHaveBeenCalledOnce();
    const next = await s.advance(context);
    expect(next.reuse).toBe('continuation');
    expect(next.engine?.input).toMatchObject({
      continuing: true,
      dwellRequests: 1,
    });
  });

  it('does not learn from a completed reply even if the old mode is restored before continuation', async () => {
    const s = fixture();
    const { context, replay, finish } = await streamingReply(s);
    s.state.modeOverride = 'quality';
    await finish();
    expect(replay).not.toHaveBeenCalled();
    s.state.modeOverride = undefined;
    const next = await s.advance(context);
    expect(next.reuse).toBe('continuation');
    expect(next.engine?.input).toMatchObject({
      continuing: false,
      dwellRequests: 0,
    });
    expect(next.engine?.input.votes).toBeUndefined();
    expect(
      next.engine?.routes.find((route) => route.pair.model === 'test/deep')
        ?.cache?.condition,
    ).toBe('cold');
  });

  it.each([
    'owner',
    'branch',
    'steering',
    'config',
    'profile',
    'epoch',
    'shutdown',
    'replacement',
    'abort',
  ])('rejects completion under stale %s', async (change) => {
    const s = fixture();
    const owner = new AbortController();
    s.state.ownerSignal = owner.signal;
    const manager = SessionManager.inMemory();
    if (change === 'steering') {
      manager.appendMessage({ role: 'user', content: 'work', timestamp: 1 });
      required(s.state.lastExtensionContext).sessionManager = manager;
    }
    const config = s.state.currentConfig;
    const { context, controller, replay, finish } = await streamingReply(s);
    if (change === 'owner') s.native.owner = 'other';
    if (change === 'branch') s.native.branch = ['sibling'];
    if (change === 'steering')
      manager.appendMessage({ role: 'user', content: 'steer', timestamp: 2 });
    if (change === 'config') s.state.currentConfig = structuredClone(config);
    if (change === 'profile') s.state.selectedProfile = 'different';
    if (change === 'epoch') s.state.requestEpoch = 1;
    if (change === 'shutdown') owner.abort();
    if (change === 'replacement') required(s.state.disposeProvider)();
    if (change === 'abort') controller.abort();
    const reply = await finish();
    expect(replay).not.toHaveBeenCalled();
    expect(s.actions.recordDebugDecision).not.toHaveBeenCalled();
    if (['abort', 'shutdown', 'replacement'].includes(change)) {
      expect(reply.stopReason).toBe('aborted');
      return;
    }
    s.state.currentConfig = config;
    s.native.owner = 'owner';
    s.native.branch = ['root'];
    s.state.lastDecision = undefined;
    expect((await s.advance(context)).tier).toBe('medium');
  });

  it.each(['completion', 'abort'])(
    'does not overwrite a superseding same-turn tool call with a late %s',
    async (outcome) => {
      const s = fixture();
      const { context, replay, finish, controller } = await streamingReply(s);
      const newer = structuredClone(context);
      const decision = await s.advance(newer);
      if (outcome === 'abort') controller.abort();
      await finish();
      expect(replay).toHaveBeenCalledOnce();
      expect(s.state.lastDecision).toBe(decision);
      expect(s.actions.recordDebugDecision).toHaveBeenCalledOnce();
      expect(s.actions.persistState).toHaveBeenCalledOnce();
      expect((await s.advance(newer)).reuse).toBe('continuation');
      expect((await s.advance(userContext())).reuse).toBe('same-turn');
    },
  );

  const pendingAdvice = (s: ReturnType<typeof fixture>) => {
    const classify = vi.mocked(s.registry.classify);
    const respond = required(classify.getMockImplementation());
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    classify.mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      return respond(...args);
    });
    return { started: started.promise, release: release.resolve };
  };

  it.each(['first', 'second'])(
    'records the surviving tool call when the %s shared classifier waiter aborts',
    async (cancelled) => {
      const s = fixture();
      const { started, release } = pendingAdvice(s);
      const context = userContext();
      const controller = new AbortController();
      const first = consume(
        s.stream(
          context,
          cancelled === 'first' ? controller.signal : undefined,
        ),
      );
      const second = consume(
        s.stream(
          context,
          cancelled === 'second' ? controller.signal : undefined,
        ),
      );
      await started;
      controller.abort();
      const aborted = await (cancelled === 'first' ? first : second);
      expect(aborted.result.stopReason).toBe('aborted');
      expect(s.delegate).not.toHaveBeenCalled();
      release();
      const survivor = await (cancelled === 'first' ? second : first);
      expect(survivor.result).toMatchObject({
        stopReason: 'toolUse',
        model: 'deep',
      });
      expect(s.registry.classify).toHaveBeenCalledOnce();
      expect(s.delegate).toHaveBeenCalledOnce();
      const decision = s.state.lastDecision;
      s.state.lastDecision = undefined;
      appendResult(context, survivor.result);
      expect(await s.advance(context)).toMatchObject({
        tier: 'high',
        reuse: 'continuation',
        targetModelId: 'deep',
      });
      expect(decision).toMatchObject({ tier: 'high', targetModelId: 'deep' });
      expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
        'deep',
        'deep',
      ]);
    },
  );

  it.each(['shutdown', 'replacement'])(
    'does not grant a waiting caller generation authority after %s',
    async (change) => {
      const s = fixture();
      const owner = new AbortController();
      s.state.ownerSignal = owner.signal;
      const { started, release } = pendingAdvice(s);
      const pending = consume(s.stream(userContext()));
      await started;
      if (change === 'shutdown') owner.abort();
      else required(s.state.disposeProvider)();
      release();
      expect((await pending).result.stopReason).toBe('aborted');
      expect(s.delegate).not.toHaveBeenCalled();
      expect(s.state.lastDecision).toBeUndefined();
      expect(s.actions.recordDebugDecision).not.toHaveBeenCalled();
    },
  );

  it('does not let a late classifier take ownership back from a newer generation', async () => {
    const s = fixture();
    const { started, release } = pendingAdvice(s);
    const earlier = consume(s.stream(userContext()));
    await started;
    const newer = userContext('next', 2);
    const decision = await s.advance(newer);
    release();
    expect((await earlier).result.stopReason).toBe('toolUse');
    expect(s.state.lastDecision).toBe(decision);
    expect(s.actions.recordDebugDecision).toHaveBeenCalledOnce();
    expect(s.actions.persistState).toHaveBeenCalledOnce();
    expect((await s.advance(newer)).reuse).toBe('continuation');
  });

  it('does not retain a failed physical response under changed controls', async () => {
    const s = fixture();
    const { replay, fail } = await streamingReply(s);
    s.state.modeOverride = 'quality';
    expect((await fail()).stopReason).toBe('error');
    expect(s.state.lastDecision).toBeUndefined();
    expect(s.actions.recordDebugDecision).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
    expect(s.delegate).toHaveBeenCalledOnce();
  });

  it('does not authorize a retry after a policy change before output', async () => {
    const s = fixture();
    s.delegate.mockImplementationOnce(() => {
      s.state.modeOverride = 'quality';
      return busy();
    });
    const { result } = await consume(s.stream(userContext()));
    expect(result.stopReason).toBe('aborted');
    expect(s.delegate).toHaveBeenCalledOnce();
    expect(s.state.getActiveHolds?.()).toEqual([]);
    expect(s.state.lastDecision).toBeUndefined();
  });
});
