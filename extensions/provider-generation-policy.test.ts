import {
  createAssistantMessageEventStream,
  isRetryableAssistantError,
} from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { consume, message } from './test/fixtures';
import { setup, userContext } from './test/provider-harness';

it.each(['error', 'stop'] as const)(
  'preserves cost but never exposes a retry after a mode change on the last attempt (%s)',
  async (reason) => {
    const s = setup();
    s.state.pinnedTierByProfile = {};
    const started = Promise.withResolvers<void>();
    const pending = createAssistantMessageEventStream();
    s.delegate.mockImplementationOnce(() => {
      started.resolve();
      return pending;
    });
    const response = consume(s.stream(userContext('maxthink trace this')));
    await started.promise;
    expect(s.state.lastDecision?.tier).toBe('high');
    s.state.modeOverride = 'quality';
    const reply = message();
    if (reason === 'error')
      pending.push({
        type: 'error',
        reason,
        error: {
          ...reply,
          content: [],
          stopReason: reason,
          errorMessage: '503 busy',
        },
      });
    else pending.push({ type: 'done', reason, message: reply });
    pending.end();
    const { result } = await response;
    expect(s.delegate).toHaveBeenCalledOnce();
    expect(s.state.accumulatedCost).toBe(reply.usage.cost.total);
    expect(s.state.getActiveHolds?.()).toEqual([]);
    if (reason === 'error') {
      expect(result.stopReason).toBe('aborted');
      expect(result.errorMessage).not.toContain('503');
      expect(isRetryableAssistantError(result)).toBe(false);
      expect(s.state.lastDecision).toBeUndefined();
      expect(s.actions.recordDebugDecision).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual(reply);
      expect(s.state.lastDecision?.tier).toBe('high');
      expect(s.actions.recordDebugDecision).toHaveBeenCalledOnce();
    }
  },
);
