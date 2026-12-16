import { describe, expect, it, vi } from 'vitest';
import { consume, events, message, required } from './test/fixtures';
import { enableAdvisors, setup, userContext } from './test/provider-harness';

const fixture = () => {
  const s = setup();
  enableAdvisors(s, 'high');
  const native = { owner: 'owner', branch: 'root' };
  Object.assign(required(s.state.lastExtensionContext).sessionManager, {
    getSessionId: () => native.owner,
    getBranch: () => [{ id: native.branch, type: 'message' }],
  });
  const classify = vi.mocked(s.registry.classify);
  const fail = () => classify.mockRejectedValueOnce(new Error('unavailable'));
  const turn = (timestamp: number) =>
    consume(
      s.stream(
        userContext('request', timestamp),
        undefined,
        `transport-${timestamp}`,
      ),
    );
  return { ...s, native, classify, fail, turn };
};

describe('provider classifier circuit', () => {
  it.each(['owner', 'approval', 'config', 'epoch'])(
    'keeps the baseline available in cooldown and isolates a new %s',
    async (boundary) => {
      const s = fixture();
      for (let index = 1; index <= 3; index++) {
        s.fail();
        await s.turn(index);
        expect(s.state.lastDecision?.classification?.outcome).toBe(
          'network-error',
        );
      }
      await s.turn(4);
      expect(s.classify).toHaveBeenCalledTimes(3);
      expect(s.delegate).toHaveBeenCalledTimes(4);
      expect(s.state.lastDecision).toMatchObject({
        tier: 'medium',
        reasonCode: 'baseline',
        classification: { outcome: 'unavailable' },
      });
      if (boundary === 'owner') s.native.owner = 'another-owner';
      if (boundary === 'approval')
        required(s.state.currentConfig.profiles.balanced?.advisor).models.push(
          'other/approved',
        );
      if (boundary === 'config')
        s.state.currentConfig = { ...s.state.currentConfig };
      if (boundary === 'epoch') s.state.requestEpoch = 1;
      await s.turn(5);
      expect(s.classify).toHaveBeenCalledTimes(4);
      expect(s.state.lastDecision).toMatchObject({
        tier: 'high',
        advisor: 'classifier',
      });
    },
  );

  it.each(['owner', 'branch', 'epoch', 'config', 'approval'])(
    'does not charge stale failures to the circuit after a change of %s',
    async (boundary) => {
      const s = fixture();
      const profile = required(s.state.currentConfig.profiles.balanced);
      const approval = required(profile.advisor);
      s.fail();
      s.fail();
      await s.turn(1);
      await s.turn(2);
      const config = s.state.currentConfig;
      s.classify.mockImplementationOnce(async () => {
        if (boundary === 'owner') s.native.owner = 'different-owner';
        if (boundary === 'branch') s.native.branch = 'sibling';
        if (boundary === 'epoch') s.state.requestEpoch = 1;
        if (boundary === 'config') s.state.currentConfig = { ...config };
        if (boundary === 'approval') profile.advisor = { models: [] };
        throw new Error('stale');
      });
      const { result } = await s.turn(3);
      if (boundary === 'approval') {
        expect(result.stopReason).toBe('stop');
        expect(s.state.lastDecision?.reasonCode).toBe('baseline');
      } else {
        expect(result.stopReason).toBe('aborted');
        expect(s.delegate).toHaveBeenCalledTimes(2);
      }
      profile.advisor = approval;
      s.state.currentConfig = config;
      s.native.owner = 'owner';
      s.native.branch = 'root';
      await s.turn(4);
      expect(s.state.lastDecision?.tier).toBe('high');
      expect(s.classify).toHaveBeenCalledTimes(4);
    },
  );

  it('does not share in-flight advice across config replacements with the same advisor', async () => {
    const s = fixture();
    const started = Promise.withResolvers<void>();
    s.classify.mockImplementationOnce(
      (_target, _context, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
          started.resolve();
        }),
    );
    const initial = s.turn(1);
    await started.promise;
    s.state.currentConfig = { ...s.state.currentConfig };
    const replacement = s.turn(1);
    expect((await initial).result.stopReason).toBe('aborted');
    expect((await replacement).result.stopReason).toBe('stop');
    expect(s.classify).toHaveBeenCalledTimes(2);
    expect(s.delegate).toHaveBeenCalledOnce();
    expect(s.state.lastDecision?.tier).toBe('high');
    await s.turn(1);
    expect(s.classify).toHaveBeenCalledTimes(2);
    expect(s.state.lastDecision?.reuse).toBe('same-turn');
  });

  it('rejects advice completed under a different effective policy', async () => {
    const s = fixture();
    const classify = required(s.classify.getMockImplementation());
    s.classify.mockImplementationOnce(async (...args) => {
      s.state.currentConfig.sessionPolicy = { returnRule: 'off' };
      return classify(...args);
    });
    await s.turn(1);
    expect(s.state.lastDecision?.reasonCode).toBe('baseline');
    await s.turn(1);
    expect(s.classify).toHaveBeenCalledTimes(2);
    expect(s.state.lastDecision?.tier).toBe('high');
  });

  it('fences same-turn reuse by effective policy, including explicit zero and false', async () => {
    const s = fixture();
    await s.turn(1);
    s.state.currentConfig.sessionPolicy = {
      stability: false,
      minDwellRequests: 0,
    };
    await s.turn(1);
    await s.turn(1);
    expect(s.classify).toHaveBeenCalledTimes(2);
    expect(s.state.lastDecision?.reuse).toBe('same-turn');
  });

  it('shares the outage across background reviews and new tasks, without moving the incumbent', async () => {
    const s = fixture();
    required(s.state.currentConfig.advisor).reviewEveryRequests = 1;
    const context = userContext();
    s.delegate.mockImplementation((target) =>
      events({
        type: 'done',
        reason: 'toolUse',
        message: message({
          model: target.id,
          stopReason: 'toolUse',
          content: [
            {
              type: 'toolCall',
              name: 'read',
              id: `call-${context.messages.length}`,
              arguments: {},
            },
          ],
        }),
      }),
    );
    for (let step = 0; step <= 4; step++) {
      if (step > 0 && step <= 3) s.fail();
      const id = `call-${context.messages.length}`;
      const { result } = await consume(s.stream(context));
      if (step) await s.waitForReviews(step);
      expect(s.state.lastDecision?.tier).toBe('high');
      context.messages.push(result, {
        role: 'toolResult',
        toolCallId: id,
        toolName: 'read',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: step + 2,
      });
    }
    expect(s.classify).toHaveBeenCalledTimes(4);
    await s.turn(10);
    expect(s.classify).toHaveBeenCalledTimes(4);
    expect(s.state.lastDecision?.tier).toBe('medium');
    expect(s.delegate).toHaveBeenCalledTimes(6);
  });
});
