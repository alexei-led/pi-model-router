import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  isRetryableAssistantError,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';
import { normalizeConfig } from './config';
import { createErrorMessage } from './provider-runtime';
import { consume, events, message, model, required } from './test/fixtures';
import { setup, userContext } from './test/provider-harness';
import type { RouterRequestObservation } from './types';

const isolated = (primary = 'isolated', fallbacks: string[] = []) => {
  const s = setup();
  s.state.currentConfig = normalizeConfig({
    models: { isolated: { model: 'test/primary', requiresOwnHistory: true } },
    profiles: { balanced: { medium: { model: primary, fallbacks } } },
  }).config;
  const history: Context = { messages: [] };
  const turn = async (signal?: AbortSignal) => {
    history.messages.push(
      ...userContext('next', history.messages.length + 1).messages,
    );
    const { result } = await consume(s.stream(history, signal));
    history.messages.push(result);
    return result;
  };
  return { ...s, history, turn };
};

const fail = () => {
  throw new Error('generation failed');
};

const adapterAbort = () =>
  Object.assign(new Error('503 interrupted'), { name: 'AbortError' });

describe('own-history after a failed turn', () => {
  it.each(['table', 'shadow', 'auto'] as const)(
    'keeps the isolated route in %s after a caller abort before output',
    async (engine) => {
      const s = isolated('isolated', ['test/fallback']);
      s.state.engineOverride = engine;
      delete s.state.pinnedTierByProfile.balanced;
      expect((await s.turn()).stopReason).toBe('stop');
      const previous = s.state.lastDecision;
      const controller = new AbortController();
      s.delegate.mockImplementationOnce(() => {
        controller.abort();
        return events();
      });
      expect(await s.turn(controller.signal)).toMatchObject({
        provider: 'router',
        model: 'balanced',
        stopReason: 'aborted',
        content: [],
      });
      expect(s.state.lastDecision).toBe(previous);
      expect(await s.turn()).toMatchObject({
        model: 'primary',
        stopReason: 'stop',
      });
      expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
        'primary',
        'primary',
        'primary',
      ]);
    },
  );

  it.each(['aborted', 'error'] as const)(
    'allows entry after an initial empty %s stub',
    async (stopReason) => {
      const s = isolated();
      if (stopReason === 'error') s.delegate.mockImplementationOnce(fail);
      const stub = await s.turn(
        stopReason === 'aborted' ? AbortSignal.abort() : undefined,
      );
      expect(stub).toMatchObject({
        provider: 'router',
        stopReason,
        content: [],
      });
      expect(await s.turn()).toMatchObject({
        model: 'primary',
        stopReason: 'stop',
      });
      expect(s.delegate.mock.calls.at(-1)?.[1].messages).toContainEqual(stub);
    },
  );

  it('allows an explicit isolated fallback after an exhausted chain, then fences the next turn to it', async () => {
    const s = isolated('test/small', ['test/fallback', 'isolated']);
    s.delegate
      .mockImplementationOnce(fail)
      .mockImplementationOnce(fail)
      .mockImplementationOnce(fail);
    expect(await s.turn()).toMatchObject({
      provider: 'router',
      stopReason: 'error',
      content: [],
    });
    s.delegate.mockImplementationOnce(fail).mockImplementationOnce(fail);
    expect((await s.turn()).model).toBe('primary');
    expect((await s.turn()).model).toBe('primary');
    expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
      'small',
      'fallback',
      'primary',
      'small',
      'fallback',
      'primary',
      'primary',
    ]);
  });

  it.each([
    { provider: 'test', model: 'fallback' },
    { stopReason: 'stop' },
    { responseModel: 'foreign' },
    { responseId: 'response' },
    { usage: message().usage },
    { usage: { ...message().usage, totalTokens: 0 } },
    { content: [{ type: 'text', text: 'partial' }] },
    {
      content: [
        { type: 'thinking', thinking: '', thinkingSignature: 'signed' },
      ],
    },
  ] satisfies Partial<AssistantMessage>[])(
    'retains the history fence with %j',
    async (fields) => {
      const s = isolated();
      const stub = createErrorMessage(
        model('balanced', { provider: 'router' }),
        'failed',
      );
      s.history.messages.push({ ...stub, ...fields });
      expect((await s.turn()).stopReason).toBe('error');
      expect(s.delegate).not.toHaveBeenCalled();
    },
  );
});

it('does not delegate if the caller cancels during final target validation', async () => {
  const s = setup();
  const controller = new AbortController();
  const find = s.registry.find;
  s.actions.beginRequest.mockReturnValue(({ stage }) => {
    if (stage === 'generating')
      vi.spyOn(s.registry, 'find').mockImplementationOnce((provider, id) => {
        controller.abort();
        return find(provider, id);
      });
  });
  const { result } = await consume(s.stream(undefined, controller.signal));
  expect(result.stopReason).toBe('aborted');
  expect(s.delegate).not.toHaveBeenCalled();
  expect(s.actions.recordDebugDecision).not.toHaveBeenCalled();
});

describe('provider cancellation without a caller signal', () => {
  it.each([adapterAbort(), new DOMException('interrupted', 'AbortError')])(
    'stops on a thrown %s in an explicit fallback',
    async (error) => {
      const s = setup();
      required(s.state.currentConfig.profiles.balanced?.medium).fallbacks = [
        'test/fallback',
        'test/small',
      ];
      const observe = vi.fn<(event: RouterRequestObservation) => void>();
      s.actions.beginRequest.mockReturnValue(observe);
      s.delegate.mockImplementationOnce(fail).mockImplementationOnce(() => {
        throw error;
      });
      const { result, received } = await consume(s.stream());
      expect(result.stopReason).toBe('aborted');
      expect(isRetryableAssistantError(result)).toBe(false);
      expect(received).toMatchObject([{ type: 'error', reason: 'aborted' }]);
      expect(observe).toHaveBeenLastCalledWith({ stage: 'cancelled' });
      expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
        'primary',
        'fallback',
      ]);
      expect(s.state.getActiveHolds?.()).toEqual([]);
      expect(s.actions.recordDebugDecision).not.toHaveBeenCalled();
      expect(s.state.lastDecision).toBeUndefined();
    },
  );

  it.each(['aborted', 'error'] as const)(
    'keeps visible partial output as physical history when the iterator throws (%s)',
    async (stopReason) => {
      const s = isolated('test/small', ['isolated']);
      const partial = message({ model: 'small', stopReason: 'pending' });
      const stream = events();
      const next = vi
        .fn<AsyncIterator<AssistantMessageEvent>['next']>()
        .mockResolvedValueOnce({
          done: false,
          value: {
            type: 'text_delta',
            contentIndex: 0,
            delta: 'answer',
            partial,
          },
        })
        .mockRejectedValueOnce(
          stopReason === 'aborted'
            ? adapterAbort()
            : new Error('connection lost'),
        );
      stream[Symbol.asyncIterator] = () => ({ next });
      s.delegate.mockReturnValueOnce(stream);
      expect(await s.turn()).toMatchObject({
        provider: 'test',
        model: 'small',
        stopReason,
        content: partial.content,
      });
      required(s.state.currentConfig.profiles.balanced).medium = {
        model: 'test/primary',
      };
      expect((await s.turn()).stopReason).toBe('error');
      expect(s.delegate).toHaveBeenCalledOnce();
    },
  );

  it('cancels before routing on an AbortError from request preparation', async () => {
    const s = setup();
    vi.spyOn(
      required(s.state.lastExtensionContext).sessionManager,
      'getBranch',
    ).mockImplementationOnce(() => {
      throw adapterAbort();
    });
    const { result } = await consume(s.stream());
    expect(result.stopReason).toBe('aborted');
    expect(s.delegate).not.toHaveBeenCalled();
  });

  it.each(['selected', 'generating'])(
    'does not retry or record a failure if lookup aborts at %s',
    async (stage) => {
      const s = setup();
      const lookupAbort = vi.fn(() => {
        throw adapterAbort();
      });
      s.actions.beginRequest.mockReturnValue((event) => {
        if (event.stage === stage)
          vi.spyOn(s.registry, 'find').mockImplementationOnce(lookupAbort);
      });
      const { result } = await consume(s.stream());
      expect(result.stopReason).toBe('aborted');
      expect(lookupAbort).toHaveBeenCalledOnce();
      expect(s.delegate).not.toHaveBeenCalled();
      expect(s.actions.recordDebugDecision).not.toHaveBeenCalled();
      expect(s.state.lastDecision).toBeUndefined();
    },
  );
});
