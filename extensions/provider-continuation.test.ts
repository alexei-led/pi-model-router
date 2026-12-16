import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeConfig } from './config';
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
