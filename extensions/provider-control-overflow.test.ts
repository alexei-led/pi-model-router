import type { UserMessage } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { normalizeConfig } from './config';
import { createEffortQueue } from './effort-queue';
import { consume, events, message, model, required } from './test/fixtures';
import { setup, userContext } from './test/provider-harness';

const overflow = '400 prompt is too long';

const fixture = async (
  content = 'maxthink trace',
  errorMessage = overflow,
  visible = false,
) => {
  const s = setup();
  const manager = SessionManager.inMemory();
  const owner = manager.getSessionId();
  s.state.lastExtensionContext = {
    ...required(s.state.lastExtensionContext),
    sessionManager: manager,
  };
  s.state.pinnedTierByProfile = {};
  s.models.push(model('deep'));
  s.state.currentConfig = normalizeConfig({
    profiles: {
      balanced: {
        medium: { model: 'test/primary', thinking: 'medium' },
        high: { model: 'test/deep' },
      },
    },
  }).config;
  const queue = createEffortQueue();
  const take = vi.fn((user: UserMessage, profile: string) =>
    queue.bind()?.(user, profile, manager),
  );
  s.state.takeQueuedEffort = take;
  queue.queue('up', 'balanced', manager);
  const user: UserMessage = { role: 'user', content, timestamp: 1 };
  const userId = manager.appendMessage(user);
  manager.appendCustomEntry('original');
  const dispatch = async () =>
    (await consume(s.stream({ messages: [user] }))).result;
  const failed = message({ content: [], stopReason: 'error', errorMessage });
  s.delegate.mockReturnValueOnce(
    events(
      ...(visible
        ? [
            {
              type: 'text_delta' as const,
              contentIndex: 0,
              delta: 'x',
              partial: failed,
            },
          ]
        : []),
      { type: 'error', reason: 'error', error: failed },
    ),
  );
  const failure = await dispatch();
  expect(failure.stopReason).toBe('error');
  expect(s.delegate).toHaveBeenCalledOnce();
  expect(take).toHaveBeenCalledOnce();
  expect(queue.direction).toBeUndefined();
  queue.queue('down', 'balanced', manager);
  const signal = new AbortController();
  const onCompaction = required(s.state.onCompaction);
  const before = () => ({
    type: 'session_before_compact' as const,
    reason: 'overflow' as const,
    willRetry: true,
    signal: signal.signal,
    branchEntries: manager.getBranch(),
  });
  const compact = () => {
    const id = manager.appendCompaction('summary', userId, 100);
    const compactionEntry = manager.getEntry(id);
    if (compactionEntry?.type !== 'compaction')
      throw new Error('missing compaction');
    return {
      type: 'session_compact' as const,
      reason: 'overflow' as const,
      willRetry: true,
      compactionEntry,
      fromExtension: false,
    };
  };
  const omit = () =>
    manager.appendContextEdit(manager.appendMessage(failure), null);
  const expectUncontrolled = async () => {
    expect((await dispatch()).model).toBe('primary');
    expect(s.state.lastDecision?.promptControl).toBeUndefined();
    expect(take).toHaveBeenCalledOnce();
    expect(queue.direction).toBe('down');
  };
  const summary = async () => {
    const { result } = await consume(
      s.stream(userContext('maxthink summary', 2)),
    );
    expect(result.model).toBe('primary');
    expect(s.state.lastDecision?.promptControl).toBeUndefined();
  };
  return {
    ...s,
    manager,
    owner,
    omit,
    expectUncontrolled,
    userId,
    failure,
    signal,
    onCompaction,
    before,
    compact,
    summary,
    dispatch,
  };
};

it.each([
  ['work', 'morethink', 'queue', 'high', overflow],
  [
    'lessthink work',
    'lessthink',
    'keyword-over-queue',
    'low',
    'prompt too long',
  ],
])(
  'reuses only the original intent after Pi compacts %s',
  async (prompt, keyword, source, effort, error) => {
    const s = await fixture(prompt, error);
    s.omit();
    s.onCompaction(s.before(), s.owner);
    await s.summary();
    await s.summary();
    s.onCompaction(s.compact(), s.owner);
    expect((await s.dispatch()).stopReason).toBe('stop');
    expect(s.state.lastDecision).toMatchObject({
      thinking: effort,
      promptControl: { keyword, source, outcome: 'applied' },
    });
    await s.expectUncontrolled();
  },
);

it.each([
  'no edit',
  'replacement edit',
  'wrong target',
  'duplicate edit',
  'out of order',
  'different error',
  'sibling',
  'visible output',
])(
  'requires the same empty pre-output error and its null edit: %s',
  async (change) => {
    const s = await fixture(
      'maxthink trace',
      overflow,
      change === 'visible output',
    );
    const { manager, owner, onCompaction } = s;
    if (change === 'sibling') manager.branch(s.userId);
    // Even a forged empty router omission cannot reopen a physical reply after output.
    const id = manager.appendMessage({
      ...s.failure,
      provider: 'router',
      model: 'balanced',
      content: [],
      errorMessage:
        change === 'different error' ? '413 prompt too long' : overflow,
    });
    if (change === 'out of order') s.compact();
    if (change !== 'no edit')
      manager.appendContextEdit(
        id,
        change === 'replacement edit' ? { content: 'new' } : null,
      );
    if (change === 'duplicate edit') manager.appendContextEdit(id, null);
    if (change === 'wrong target') manager.appendContextEdit(s.userId, null);
    onCompaction(s.before(), owner);
    onCompaction(s.compact(), owner);
    await s.expectUncontrolled();
  },
);

it.each([
  'no start',
  'no retry',
  'manual',
  'threshold',
  'failed',
  'cancelled',
  'no compaction',
  'second compaction',
  'different compaction',
  'wrong owner',
  'dispatch before start',
  'dispatch after compaction',
])(
  'requires exactly one successful native overflow compaction: %s',
  async (change) => {
    const s = await fixture();
    s.omit();
    if (change === 'dispatch before start') await s.summary();
    if (change !== 'no start')
      s.onCompaction(
        {
          ...s.before(),
          reason: change === 'manual' ? 'manual' : 'overflow',
          willRetry: change !== 'no retry',
        },
        s.owner,
      );
    if (change === 'failed') s.onCompaction(undefined, s.owner);
    if (change === 'cancelled') s.signal.abort();
    if (change !== 'no compaction') {
      const after = s.compact();
      if (change === 'different compaction')
        after.compactionEntry = { ...after.compactionEntry, id: 'other' };
      s.onCompaction(
        { ...after, reason: change === 'threshold' ? 'threshold' : 'overflow' },
        change === 'wrong owner' ? 'foreign' : s.owner,
      );
    }
    if (change === 'second compaction') s.compact();
    if (change === 'dispatch after compaction') await s.summary();
    await s.expectUncontrolled();
  },
);

it.each(['config', 'profile', 'steering', 'disposal'])(
  'rejects a compacted control after %s changes',
  async (change) => {
    const s = await fixture();
    s.omit();
    s.onCompaction(s.before(), s.owner);
    if (change === 'disposal') required(s.state.disposeProvider)();
    s.onCompaction(s.compact(), s.owner);
    if (change === 'config')
      s.state.currentConfig = { ...s.state.currentConfig };
    if (change === 'profile')
      s.state.currentConfig.profiles.balanced = structuredClone(
        required(s.state.currentConfig.profiles.balanced),
      );
    if (change === 'steering')
      s.manager.appendMessage({ role: 'user', content: 'next', timestamp: 2 });
    if (change === 'disposal') s.state.lastRegisteredModels = '';
    await s.expectUncontrolled();
  },
);

it.each(['fetch failed', '400 bad request'])(
  'does not bridge unrelated compaction for %s',
  async (error) => {
    const s = await fixture('maxthink trace', error);
    s.omit();
    s.onCompaction(s.before(), s.owner);
    s.onCompaction(s.compact(), s.owner);
    await s.expectUncontrolled();
  },
);

it('does not extend the transport retry epoch over a summary stream', async () => {
  const s = await fixture('maxthink trace', 'fetch failed');
  s.omit();
  s.onCompaction(s.before(), s.owner);
  await s.summary();
  await s.expectUncontrolled();
});

it('does not rearm a second compact-and-retry for the same failure loop', async () => {
  const s = await fixture();
  s.omit();
  s.onCompaction(s.before(), s.owner);
  s.onCompaction(s.compact(), s.owner);
  s.delegate.mockImplementationOnce(() => {
    throw new Error(overflow);
  });
  const failure = await s.dispatch();
  expect(failure.stopReason).toBe('error');
  expect(s.state.lastDecision?.promptControl?.keyword).toBe('maxthink');
  s.manager.appendContextEdit(s.manager.appendMessage(failure), null);
  s.onCompaction(s.before(), s.owner);
  s.onCompaction(s.compact(), s.owner);
  await s.expectUncontrolled();
});
