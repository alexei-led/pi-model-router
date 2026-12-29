import type { Context, Message } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import {
  buildClassifierContext,
  currentGoalExcerpt,
  estimateClassifierTextTokens,
  notificationMessageIndices,
} from './context';
import { message } from './test/fixtures';

const user = (text: string): Message => ({
  role: 'user',
  content: text,
  timestamp: 1,
});
const tool = (
  text: string,
  isError = false,
): Extract<Message, { role: 'toolResult' }> => ({
  role: 'toolResult',
  toolName: 'bash',
  toolCallId: 'call',
  timestamp: 2,
  isError,
  content: [{ type: 'text', text }],
});
const options = {
  previousTurns: 2,
  maxHistoryTokens: 1500,
  toolResults: 'last' as const,
  maxToolTokens: 250,
  currentLoopMessages: 8,
};

describe('buildClassifierContext', () => {
  it('keeps the task goal and bounded notification progress separate', () => {
    const result = buildClassifierContext(
      {
        messages: [
          user('diagnose the original failure'),
          tool('checks passed'),
          user('worker finished checking'),
        ],
      },
      3000,
      { ...options, toolResults: 'recent' },
      [2],
    );
    expect(result.state.currentRequest.text).toBe(
      'diagnose the original failure',
    );
    expect(result.state.recentDialogue).toContainEqual({
      role: 'user',
      scope: 'notification',
      text: 'worker finished checking',
      truncated: false,
    });
    expect(result.state.recentToolEvidence).toEqual([
      {
        text: 'checks passed',
        isError: false,
        truncated: false,
        scope: 'current',
      },
    ]);
  });

  it('defaults to two previous turns and only the last native error', () => {
    const context: Context = {
      messages: [
        user('OLD_TASK'),
        message({ content: [{ type: 'text', text: 'OLD_ANSWER' }] }),
        user('previous task'),
        message({ content: [{ type: 'text', text: 'previous answer' }] }),
        user('recent task'),
        tool('failed once', true),
        tool('ERROR appears in successful output', false),
        message({ content: [{ type: 'text', text: 'recent answer' }] }),
        user('now'),
      ],
    };
    const result = buildClassifierContext(context, 12000);
    expect(result.state.recentDialogue.map((entry) => entry.text)).toEqual([
      'previous task',
      'previous answer',
      'recent task',
      'recent answer',
    ]);
    expect(result.state.recentToolEvidence).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('OLD_');
    const failed = buildClassifierContext(
      { messages: [user('task'), tool('nonzero exit', true), user('fix')] },
      12000,
    );
    expect(failed.state.recentToolEvidence).toEqual([
      {
        text: 'nonzero exit',
        isError: true,
        truncated: false,
        scope: 'previous',
      },
    ]);
  });

  it('does not resurrect an old failure after a successful binary-only tool result', () => {
    const result = buildClassifierContext(
      {
        messages: [
          user('task'),
          tool('OLD_FAILURE', true),
          {
            ...tool(''),
            content: [
              { type: 'image', data: 'PRIVATE_IMAGE', mimeType: 'image/png' },
            ],
          },
          user('now'),
        ],
      },
      12000,
    );
    expect(result.state.recentToolEvidence).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/OLD_FAILURE|PRIVATE_IMAGE/);
  });
  it('keeps user-turn anchors and the last text answer despite many tool calls', () => {
    const context: Context = {
      messages: [
        user('Design a parser'),
        message({ content: [{ type: 'text', text: 'I will inspect it' }] }),
        ...Array.from({ length: 10 }, () =>
          message({
            content: [
              {
                type: 'toolCall',
                id: 'call',
                name: 'read',
                arguments: { secret: 'PRIVATE_ARGUMENTS' },
              },
            ],
          }),
        ),
        tool('output '.repeat(2000)),
        message({
          content: [
            {
              type: 'text',
              text: 'Option 1: recursive descent. Option 2: Pratt parser.',
            },
          ],
        }),
        user('Сделай второй вариант'),
      ],
    };
    const result = buildClassifierContext(context, 12000, options);
    expect(result.state.currentRequest.text).toBe('Сделай второй вариант');
    expect(result.state.recentDialogue.map((entry) => entry.text)).toEqual([
      'Design a parser',
      'Option 1: recursive descent. Option 2: Pratt parser.',
    ]);
    expect(
      estimateClassifierTextTokens(
        result.state.recentToolEvidence[0]?.text ?? '',
      ),
    ).toBeLessThanOrEqual(250);
    expect(result.state.recentToolEvidence[0]?.truncated).toBe(true);
    expect(result.metrics.historyTurns).toBe(1);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });

  it('preserves the end of a long current request before allocating older history', () => {
    const result = buildClassifierContext(
      {
        messages: [
          user('old'),
          tool('irrelevant'),
          user(`BEGIN ${'x'.repeat(20000)} END INSTRUCTION`),
        ],
      },
      400,
      options,
    );
    expect(result.state.currentRequest.text).toMatch(
      /^BEGIN .*END INSTRUCTION$/s,
    );
    expect(
      estimateClassifierTextTokens(result.state.currentRequest.text),
    ).toBeLessThanOrEqual(400);
    expect(result.state.currentRequest.truncated).toBe(true);
    expect(result.state.recentDialogue).toEqual([]);
    expect(result.state.recentToolEvidence).toEqual([]);
    expect(
      result.metrics.currentRequestTokens +
        result.metrics.historyTokens +
        result.metrics.toolTokens,
    ).toBeLessThanOrEqual(400);
  });

  it('can disable dialogue and tools independently', () => {
    const context: Context = {
      messages: [
        user('old'),
        tool('evidence'),
        message({ content: [{ type: 'text', text: 'answer' }] }),
        user('now'),
      ],
    };
    const minimal = buildClassifierContext(context, 1000, {
      ...options,
      previousTurns: 0,
      toolResults: 'none',
    });
    expect(minimal.state.recentDialogue).toEqual([]);
    expect(minimal.state.recentToolEvidence).toEqual([]);
    const evidence = buildClassifierContext(context, 1000, {
      ...options,
      previousTurns: 0,
    });
    expect(evidence.state.recentToolEvidence[0]?.text).toBe('evidence');
  });

  it('includes bounded current-loop assistant and configured tool evidence', () => {
    const context: Context = {
      messages: [
        user('Implement retry handling, then update docs.'),
        message({
          content: [
            { type: 'text', text: 'I am tracing the request lifecycle.' },
          ],
        }),
        tool('One transient failure', true),
        message({
          content: [
            {
              type: 'text',
              text: 'The retry now passes; I am moving to documentation.',
            },
          ],
        }),
        message({
          content: [
            { type: 'thinking', thinking: 'PRIVATE_THINKING' },
            {
              type: 'toolCall',
              id: 'edit',
              name: 'edit',
              arguments: { secret: 'PRIVATE_ARGUMENT' },
            },
          ],
        }),
        tool('Changed extensions/provider.ts', false),
      ],
    };
    const result = buildClassifierContext(context, 2000, {
      ...options,
      toolResults: 'recent',
    });
    expect(result.state.currentRequest.text).toBe(
      'Implement retry handling, then update docs.',
    );
    expect(result.state.recentDialogue.map((entry) => entry.text)).toEqual([
      'I am tracing the request lifecycle.',
      'The retry now passes; I am moving to documentation.',
    ]);
    expect(result.state.recentToolEvidence.map((entry) => entry.text)).toEqual([
      'One transient failure',
      'Changed extensions/provider.ts',
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /PRIVATE_THINKING|PRIVATE_ARGUMENT/,
    );
    expect(
      result.metrics.historyTokens + result.metrics.toolTokens,
    ).toBeLessThanOrEqual(2000);
  });

  it('bounds current-loop messages and keeps the newest evidence within the shared budget', () => {
    const context: Context = {
      messages: [
        user('Fix the failure.'),
        ...Array.from({ length: 12 }, (_, index) =>
          message({
            content: [
              {
                type: 'text',
                text: `PROGRESS_${index} ${'x'.repeat(400)}`,
              },
            ],
          }),
        ),
        tool(`LATEST_RESULT ${'y'.repeat(400)}`, true),
      ],
    };
    const result = buildClassifierContext(context, 500, {
      ...options,
      maxHistoryTokens: 300,
      maxToolTokens: 250,
      currentLoopMessages: 4,
    });
    const visible = JSON.stringify(result.state);
    expect(visible).toContain('PROGRESS_11');
    expect(visible).toContain('LATEST_RESULT');
    expect(visible).not.toContain('PROGRESS_0');
    expect(
      result.metrics.currentRequestTokens +
        result.metrics.historyTokens +
        result.metrics.toolTokens,
    ).toBeLessThanOrEqual(500);
  });

  it('bounds multiple recent tool results and keeps the newest evidence', () => {
    const result = buildClassifierContext(
      {
        messages: [
          user('Check the current work.'),
          ...Array.from({ length: 4 }, (_, index) =>
            tool(`RESULT_${index} ${'x'.repeat(4000)}`),
          ),
        ],
      },
      500,
      { ...options, toolResults: 'recent', maxToolTokens: 250 },
    );
    expect(result.metrics.toolTokens).toBeLessThanOrEqual(250);
    expect(
      result.metrics.currentRequestTokens +
        result.metrics.historyTokens +
        result.metrics.toolTokens,
    ).toBeLessThanOrEqual(500);
    expect(JSON.stringify(result.state)).toContain('RESULT_3');
  });

  it('does not revive prior-task errors after a successful current-loop result', () => {
    const result = buildClassifierContext(
      {
        messages: [
          user('Old task'),
          tool('OLD_PRIVATE_FAILURE', true),
          user('New task'),
          message({ content: [{ type: 'text', text: 'Current work' }] }),
          tool('Current success'),
        ],
      },
      1000,
    );
    expect(result.state.recentToolEvidence).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('OLD_PRIVATE_FAILURE');
  });

  it.each([
    ['none', 0],
    ['last', 1],
    ['last-error', 0],
    ['recent', 2],
  ] as const)('keeps the %s tool-evidence exposure contract', (mode, count) => {
    const result = buildClassifierContext(
      {
        messages: [
          user('Current task'),
          tool('First error', true),
          tool('Last success'),
        ],
      },
      1000,
      { ...options, toolResults: mode },
    );
    expect(result.state.recentToolEvidence).toHaveLength(count);
  });

  it('reserves bounded progress context when the original goal is long', () => {
    const result = buildClassifierContext(
      {
        messages: [
          user(`GOAL ${'x'.repeat(20000)}`),
          message({
            content: [{ type: 'text', text: 'CURRENT_PROGRESS' }],
          }),
          tool('CURRENT_RESULT'),
        ],
      },
      500,
      { ...options, toolResults: 'last' },
    );
    expect(result.state.currentRequest.truncated).toBe(true);
    expect(JSON.stringify(result.state)).toContain('CURRENT_PROGRESS');
    expect(JSON.stringify(result.state)).toContain('CURRENT_RESULT');
    expect(
      result.metrics.currentRequestTokens +
        result.metrics.historyTokens +
        result.metrics.toolTokens,
    ).toBeLessThanOrEqual(500);
  });

  it('never carries an old failed result into a later unrelated turn', () => {
    const result = buildClassifierContext(
      {
        messages: [
          user('old task'),
          tool('OLD_FAILURE', true),
          user('new task'),
          message({ content: [{ type: 'text', text: 'new answer' }] }),
          user('follow up'),
          tool('FUTURE_RESULT', true),
        ],
      },
      12000,
      options,
    );
    expect(result.state.recentToolEvidence).toEqual([
      {
        text: 'FUTURE_RESULT',
        isError: true,
        truncated: false,
        scope: 'current',
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('OLD_FAILURE');
  });

  it('excludes system prompts, tool schemas, arguments, thinking and binary blocks', () => {
    const context: Context = {
      systemPrompt: 'PRIVATE_SYSTEM',
      tools: [
        { name: 'private', description: 'PRIVATE_SCHEMA', parameters: {} },
      ],
      messages: [
        user('before'),
        message({
          content: [
            { type: 'thinking', thinking: 'PRIVATE_THINKING' },
            {
              type: 'toolCall',
              id: 'call',
              name: 'bash',
              arguments: { secret: 'PRIVATE_ARGS' },
            },
          ],
        }),
        {
          ...tool('public error', true),
          content: [
            { type: 'text', text: 'public error' },
            { type: 'image', data: 'PRIVATE_IMAGE', mimeType: 'image/png' },
          ],
        },
        user('fix it'),
      ],
    };
    const result = buildClassifierContext(context, 12000, options);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(result.state.recentToolEvidence[0]?.isError).toBe(true);
  });

  it.each([1, 3, 4, 5])(
    'does not split Unicode surrogate pairs at budget %s',
    (budget) => {
      const result = buildClassifierContext(
        { messages: [user('😀reference😄')] },
        budget,
        options,
      );
      const text = result.state.currentRequest.text;
      expect(new TextDecoder().decode(new TextEncoder().encode(text))).toBe(
        text,
      );
      expect(estimateClassifierTextTokens(text)).toBeLessThanOrEqual(budget);
    },
  );

  it.each([1, 2, 3, 50, 1000, 4000, 12000])(
    'respects the total text budget %s',
    (budget) => {
      const context: Context = {
        messages: [
          user('a'.repeat(4000)),
          message({ content: [{ type: 'text', text: 'b'.repeat(4000) }] }),
          tool('c'.repeat(10000)),
          user('new'),
        ],
      };
      const result = buildClassifierContext(context, budget, options);
      expect(
        result.metrics.currentRequestTokens +
          result.metrics.historyTokens +
          result.metrics.toolTokens,
      ).toBeLessThanOrEqual(budget);
      expect(result.metrics.historyTokens).toBeLessThanOrEqual(
        options.maxHistoryTokens,
      );
      expect(result.metrics.toolTokens).toBeLessThanOrEqual(
        options.maxToolTokens,
      );
    },
  );
});

describe('native notification provenance', () => {
  const entry = (
    details: unknown,
    customType = 'fixture-status',
  ): SessionEntry => ({
    type: 'custom_message',
    customType,
    details,
    id: 'notice',
    parentId: null,
    timestamp: new Date(1).toISOString(),
    content: 'worker finished',
    display: true,
  });
  const context: Context = { messages: [user('worker finished')] };
  it.each([
    [
      'explicit notification',
      { router: { intent: 'notification' } },
      'fixture-status',
      [0],
    ],
    ['known completion', undefined, 'subagent-notify', [0]],
    [
      'incremental child completion',
      undefined,
      'subagent-incremental-child-notify',
      [0],
    ],
    [
      'incremental explicit steering',
      { router: { intent: 'steering' } },
      'subagent-incremental-child-notify',
      [],
    ],
    [
      'incremental invalid intent',
      { router: { intent: 'invalid' } },
      'subagent-incremental-child-notify',
      [],
    ],
    [
      'explicit steering',
      { router: { intent: 'steering' } },
      'subagent-notify',
      [],
    ],
    [
      'invalid completion intent',
      { router: { intent: 'invalid' } },
      'subagent-notify',
      [],
    ],
    ['unknown type', undefined, 'intercom_message', []],
    ['malformed details', { router: null }, 'fixture-status', []],
  ])(
    '%s uses provenance, not message wording',
    (_name, details, type, expected) => {
      expect(
        notificationMessageIndices(context, [entry(details, type)]),
      ).toEqual(expected);
    },
  );
  it('matches configured native types exactly, not prompt patterns', () => {
    const native = entry(undefined, 'intercom_message');
    expect(
      notificationMessageIndices(context, [native], ['intercom_message']),
    ).toEqual([0]);
    expect(
      notificationMessageIndices(context, [native], ['intercom.*']),
    ).toEqual([]);
    expect(
      notificationMessageIndices(
        context,
        [entry({ router: { intent: 'steering' } }, 'intercom_message')],
        ['intercom_message'],
      ),
    ).toEqual([]);
    expect(
      notificationMessageIndices(
        { messages: [user('**From a peer**')] },
        [native],
        ['intercom_message'],
      ),
    ).toEqual([]);
  });
  it('requires exact content and timestamp on the current native branch', () => {
    const native = entry({ router: { intent: 'notification' } });
    expect(notificationMessageIndices(context, [])).toEqual([]);
    expect(
      notificationMessageIndices(
        { messages: [{ ...user('worker finished'), timestamp: 2 }] },
        [native],
      ),
    ).toEqual([]);
    expect(
      notificationMessageIndices({ messages: [user('change the goal')] }, [
        native,
      ]),
    ).toEqual([]);
  });
  it.each([false, true])(
    'does not hide a real user with a colliding notification, reverse=%s',
    (reverse) => {
      const notification = entry({ router: { intent: 'notification' } });
      const human: SessionEntry = {
        type: 'message',
        id: 'human',
        parentId: 'notice',
        timestamp: new Date(1).toISOString(),
        message: user('worker finished'),
      };
      expect(
        notificationMessageIndices(
          context,
          reverse ? [human, notification] : [notification, human],
        ),
      ).toEqual([]);
    },
  );
});

describe('classifier evidence masking before truncation', () => {
  it('consumes repeated JWT prefixes without losing long tokens or neighboring credentials', () => {
    const header = 'eyJ'.repeat(100_000);
    const { state } = buildClassifierContext(
      { messages: [user(`${header} sk-HIDDEN ${header}.HIDDEN.signature`)] },
      100,
    );
    expect(state.currentRequest.text).toContain('eyJ');
    expect(state.currentRequest.text).not.toContain('HIDDEN');
    expect(state.currentRequest.text).toContain('[masked]');
  });
  it.each([
    'Authorization: Bearer HIDDEN',
    'proxy-authorization: Basic HIDDEN',
    'Authorization: Bearer\r\n  HIDDEN',
    'Set-Cookie: session=HIDDEN; secure',
    'X-API-Key: HIDDEN',
    'export AWS_SECRET_ACCESS_KEY=HIDDEN',
    'clientSecret = "HIDDEN with spaces"',
    `db_password='multiline\nHIDDEN'`,
    JSON.stringify({ nested: { refreshToken: 'HIDDEN' } }),
    JSON.stringify({ text: JSON.stringify({ apiKey: 'HIDDEN' }) }),
    'https://user:HIDDEN@fixture.invalid',
    'curl -u sample:HIDDEN https://fixture.invalid',
    'curl --user="sample:HIDDEN with spaces" https://fixture.invalid',
    'client-certificate-data: "HIDDEN"',
    'client-key-data:\n  HIDDEN',
    'client-key-data: |\n  HIDDENFIRST\n  HIDDENSECOND\nserver: fixture.invalid',
    'ghp_HIDDEN github_pat_HIDDEN sk-proj-HIDDEN',
    'eyJabc.HIDDEN.ABCDEFG',
    'HIDDEN\n-----END ENCRYPTED PRIVATE KEY-----',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nHIDDEN',
  ])('masks %s without modifying source messages', (secret) => {
    const context = { messages: [user(`${secret}\npublic`)] };
    const result = buildClassifierContext(context, 1000);
    expect(result.state.currentRequest.text).not.toContain('HIDDEN');
    expect(context.messages[0]?.content).toContain('HIDDEN');
  });

  it.each([false, true])(
    'masks across selected prior turns, tools, request and loop in transcript order (tool first: %s)',
    (toolFirst) => {
      const answer = (text: string) =>
        message({ content: [{ type: 'text', text }] });
      const previous = [answer('HIDDEN_ANSWER'), tool('HIDDEN_TOOL', true)];
      const context = {
        messages: [
          user(`public ${'x'.repeat(2000)} -----BEGIN PRIVATE KEY-----`),
          answer('HIDDEN_OLD'),
          user('HIDDEN_USER'),
          ...(toolFirst ? previous.reverse() : previous),
          user('HIDDEN_REQUEST'),
          answer('HIDDEN_PROGRESS'),
          user('-----END PRIVATE KEY-----\nsafe notification'),
        ],
      };
      const { state, metrics } = buildClassifierContext(
        context,
        100,
        { ...options, maxHistoryTokens: 80 },
        [7],
      );
      expect(JSON.stringify(state)).not.toContain('HIDDEN');
      expect(state.recentDialogue.at(-1)?.text).toContain('safe notification');
      expect(state.recentToolEvidence[0]?.text).toBe('[masked]');
      expect(state.currentRequest.text).toBe('[masked]');
      expect(currentGoalExcerpt(context, 5, [7])).toEqual(state.currentRequest);
      expect(metrics.truncatedBlocks).toBeGreaterThan(0);
      expect(
        metrics.currentRequestTokens +
          metrics.historyTokens +
          metrics.toolTokens,
      ).toBeLessThanOrEqual(100);
      expect(context.messages[5]?.content).toBe('HIDDEN_REQUEST');
    },
  );

  it('carries a clipped prior answer into selected loop tools without consulting superseded evidence', () => {
    const context: Context = {
      messages: [
        user('old'),
        {
          ...tool('', true),
          get content(): never {
            throw new Error('read superseded prior tool');
          },
        },
        message({
          content: [{ type: 'text', text: '-----BEGIN PRIVATE KEY-----' }],
        }),
        user('HIDDEN_REQUEST'),
        { role: 'system', content: '-----END PRIVATE KEY-----', timestamp: 2 },
        tool('HIDDEN_TOOL'),
        tool('-----END PRIVATE KEY-----\nsafe'),
      ],
    };
    const policy = {
      ...options,
      maxHistoryTokens: 0,
      toolResults: 'recent' as const,
    };
    const { state } = buildClassifierContext(context, 100, policy);
    expect(state.recentDialogue).toEqual([]);
    expect(state.currentRequest.text).toBe('[masked]');
    expect(state.recentToolEvidence.map((entry) => entry.text)).toEqual([
      '[masked]',
      '[masked]\nsafe',
    ]);
    expect(currentGoalExcerpt(context, 10, [], policy)).toEqual(
      state.currentRequest,
    );
  });

  it('honors the configured prior tool selection for anchors even without dialogue', () => {
    const excluded = {
      ...tool(''),
      get content(): never {
        throw new Error('read excluded tool');
      },
    };
    const context = {
      messages: [
        user('old'),
        excluded,
        tool('-----BEGIN RSA PRIVATE KEY-----'),
        user('HIDDEN_GOAL'),
        message({
          content: [
            { type: 'text', text: '-----END RSA PRIVATE KEY-----\nsafe' },
          ],
        }),
      ],
    };
    const policy = { ...options, previousTurns: 0 };
    expect(currentGoalExcerpt(context, 10, [], policy).text).toBe('[masked]');
    const { state } = buildClassifierContext(context, 100, policy);
    expect(state.currentRequest.text).toBe('[masked]');
    expect(state.recentDialogue.map((entry) => entry.text)).toEqual([
      '[masked]\nsafe',
    ]);
    expect(state.recentToolEvidence[0]?.scope).toBe('previous');
    const disabled = { ...policy, toolResults: 'none' as const };
    const skipped = {
      messages: [user('old'), excluded, user('ordinary goal')],
    };
    expect(currentGoalExcerpt(skipped, 10, [], disabled).text).toBe(
      'ordinary goal',
    );
    expect(
      buildClassifierContext(skipped, 100, disabled).state.recentToolEvidence,
    ).toEqual([]);
  });

  it('closes a prior assistant key at a later tool without reading thinking or tool arguments', () => {
    const context = {
      messages: [
        user('safe user'),
        message({
          content: [{ type: 'text', text: '-----BEGIN PRIVATE KEY-----' }],
        }),
        message({
          content: [
            {
              type: 'thinking',
              get thinking(): never {
                throw new Error('read thinking');
              },
            },
            {
              type: 'toolCall',
              id: 'c',
              name: 'test',
              get arguments(): never {
                throw new Error('read arguments');
              },
            },
          ],
        }),
        tool('HIDDEN\n-----END PRIVATE KEY-----\nsafe tool', true),
        user('safe request'),
      ],
    };
    const { state } = buildClassifierContext(context, 100);
    expect(state.recentToolEvidence[0]?.text).toBe('[masked]\nsafe tool');
    expect(state.currentRequest.text).toBe('safe request');
    expect(currentGoalExcerpt(context, 20)).toEqual(state.currentRequest);
  });

  it('masks a split private key and API token before clipping goals and tool blocks', () => {
    const context: Context = {
      messages: [
        {
          role: 'user',
          timestamp: 1,
          content: [
            { type: 'text', text: 'inspect -----BEG' },
            { type: 'text', text: 'IN RSA PRIVATE KEY-----\nHIDDEN' },
            {
              type: 'text',
              text: '\n-----END RSA PRIVATE KEY-----\nkeep this',
            },
          ],
        },
        {
          ...tool(''),
          content: [
            { type: 'text', text: `${'x'.repeat(2000)} sk-pr` },
            { type: 'text', text: `oj-${'HIDDEN'.repeat(1000)}` },
          ],
        },
        tool(
          `debug\n${'z'.repeat(2000)}\nTOKEN=${'HIDDEN'.repeat(1000)}`,
          true,
        ),
      ],
    };
    const result = buildClassifierContext(context, 100, {
      ...options,
      toolResults: 'recent',
    });
    expect(result.state.currentRequest.text).toBe(
      'inspect [masked]\nkeep this',
    );
    expect(
      result.state.recentToolEvidence.map((entry) => entry.truncated),
    ).toEqual([true, true]);
    expect(JSON.stringify(result.state)).not.toMatch(/HIDDEN|DEN|PRIVATE KEY/);
    expect(
      result.metrics.currentRequestTokens + result.metrics.toolTokens,
    ).toBeLessThanOrEqual(100);
    expect(currentGoalExcerpt(context, 20)).toEqual(
      result.state.currentRequest,
    );
    const longGoal = {
      messages: [
        user(`review ${'x'.repeat(5000)}\napi_key=${'HIDDEN'.repeat(1000)}`),
      ],
    };
    const anchor = currentGoalExcerpt(longGoal, 20);
    expect(anchor.truncated).toBe(true);
    expect(anchor.text).not.toContain('HIDDEN');
    expect(estimateClassifierTextTokens(anchor.text)).toBeLessThanOrEqual(20);
  });
});

it('does not expose middle fragments of a private key spread across selected loop messages', () => {
  const result = buildClassifierContext(
    {
      messages: [
        user('debug the parser'),
        tool('-----BEGIN RSA PRIVATE KEY-----'),
        message({ content: [{ type: 'text', text: 'HIDDEN' }] }),
        tool('HIDDEN', true),
        tool('-----END RSA PRIVATE KEY-----\nsafe next line'),
      ],
    },
    1000,
    { ...options, toolResults: 'recent' },
  );
  expect(JSON.stringify(result.state)).not.toContain('HIDDEN');
  expect(JSON.stringify(result.state)).toContain('safe next line');
});

it('does not lose a credential boundary while masking another text block', () => {
  const content = ['inspect', 'sk-proj-HIDDEN', '\napi_key=HIDDEN'].map(
    (text) => ({ type: 'text' as const, text }),
  );
  const { state } = buildClassifierContext(
    { messages: [{ role: 'user', timestamp: 1, content }] },
    100,
  );
  expect(state.currentRequest.text).not.toContain('HIDDEN');
  expect(
    currentGoalExcerpt({ messages: [user('review task-documents')] }, 100).text,
  ).toBe('review task-documents');
});
