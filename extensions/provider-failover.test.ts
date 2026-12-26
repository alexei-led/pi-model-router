import {
  isRetryableAssistantError,
  normalizeContext,
} from '@earendil-works/pi-ai';
import { streamSimple as streamAnthropic } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as streamCodex } from '@earendil-works/pi-ai/api/openai-codex-responses';
import { afterEach, expect, it, vi } from 'vitest';
import { normalizeConfig } from './config';
import { aggregateDecisions } from './observability/stats';
import {
  createProviderHolds,
  observeDelegateFailure,
} from './provider-failover';
import { snapshotDecision } from './state';
import { consume, events, message, model, required } from './test/fixtures';
import { setup, userContext } from './test/provider-harness';

const fixture = () => {
  const s = setup();
  s.models.push(
    model('opus', { api: 'anthropic-messages', provider: 'claude-work' }),
    model('sonnet', { api: 'anthropic-messages', provider: 'claude-work' }),
    model('sol', { provider: 'openai-work' }),
    model('deepseek', { provider: 'valar' }),
  );
  s.state.currentConfig = normalizeConfig({
    models: {
      opus: { model: 'claude-work/opus', quotaGroup: 'claude-plan' },
      sonnet: { model: 'claude-work/sonnet', quotaGroup: 'claude-plan' },
    },
    profiles: {
      balanced: {
        medium: {
          model: 'opus',
          fallbacks: ['sonnet', 'openai-work/sol', 'valar/deepseek'],
        },
      },
    },
  }).config;
  const result = (turn: number) =>
    consume(s.stream(userContext('prompt', turn)));
  const calls = () => s.delegate.mock.calls.map(([target]) => target.id);
  return { ...s, result, calls };
};

const rejected = (errorMessage: string) => ({
  type: 'error' as const,
  reason: 'error' as const,
  error: message({ stopReason: 'error', errorMessage }),
});

const clock = () => {
  const now = Date.UTC(2026, 10, 19, 12);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  return now;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  {
    api: 'openai-codex-responses',
    status: undefined,
    text: 'Codex error: The usage limit has been reached',
    kind: 'quota',
    minutes: 15,
    resetKnown: false,
  },
  {
    api: 'anthropic-messages',
    status: 400,
    text: `400 {"type":"error","error":{"type":"invalid_request_error","message":"You're out of extra usage. Add funds."}}`,
    kind: 'quota',
    minutes: 15,
    resetKnown: false,
  },
  {
    api: 'anthropic-messages',
    status: 400,
    text: String.raw`400 {"type":"error","error":{"type":"invalid_request_error","message":"Invalid input: \"You're out of extra usage.\""}}`,
    kind: 'request',
    minutes: undefined,
    resetKnown: false,
  },
  {
    api: 'openai-codex-responses',
    status: 429,
    text: 'You have hit your ChatGPT usage limit.',
    kind: 'capacity',
    minutes: 0.25,
    resetKnown: false,
  },
  {
    api: 'openai-codex-responses',
    status: 429,
    text: 'Upstream quoted "You have hit your ChatGPT usage limit. Try again in ~4140 min."',
    kind: 'capacity',
    minutes: 0.25,
    resetKnown: false,
  },
] as const)(
  'classifies $text as $kind',
  async ({ api, status, text, kind, minutes, resetKnown }) => {
    const now = clock();
    const observed = observeDelegateFailure(api, {});
    if (status !== undefined)
      await observed.options.onResponse?.({ status, headers: {} }, model());
    const failure = observed.classify(text);
    expect(failure.kind).toBe(kind);
    if (kind === 'quota') expect(failure).toMatchObject({ shared: true });
    const holds = createProviderHolds();
    const hold = holds.record({ profiles: {} }, 'test/primary', failure);
    if (minutes === undefined) expect(hold).toBeUndefined();
    else
      expect(hold).toMatchObject({ until: now + minutes * 60_000, resetKnown });
  },
);

it.each([
  ['usage_limit_reached', 'quota', 4140],
  ['rate_limit_error', 'capacity', 0.25],
] as const)(
  'keeps the Codex SDK HTTP 429 code %s distinct',
  async (type, kind, minutes) => {
    const now = clock();
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        {
          error: { type, plan_type: 'pro', resets_at: now / 1000 + 4140 * 60 },
        },
        { status: 429 },
      ),
    );
    const token = Buffer.from(
      JSON.stringify({
        'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' },
      }),
    ).toString('base64');
    const observed = observeDelegateFailure('openai-codex-responses', {
      apiKey: `test.${token}.test`,
      fetch,
      transport: 'sse',
      maxRetries: 0,
    });
    const { compat: _compat, ...target } = model('sol');
    const result = await streamCodex(
      { ...target, api: 'openai-codex-responses' },
      normalizeContext(userContext()),
      observed.options,
    ).result();
    expect(result.errorMessage).toBe(
      'You have hit your ChatGPT usage limit (pro plan). Try again in ~4140 min.',
    );
    const failure = observed.classify(result.errorMessage);
    if (kind === 'quota') expect(failure).toMatchObject({ shared: true });
    const hold = createProviderHolds().record(
      { profiles: {} },
      'test/sol',
      failure,
    );
    expect(hold).toMatchObject({
      kind,
      until: now + minutes * 60_000,
      resetKnown: kind === 'quota',
    });
  },
);

it('uses the next independent fallback after a Claude SDK extra-usage rejection', async () => {
  const s = fixture();
  const fetch = vi.fn<typeof globalThis.fetch>(() =>
    Promise.resolve(
      Response.json(
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: "You're out of extra usage. Add funds.",
          },
        },
        { status: 400 },
      ),
    ),
  );
  vi.stubGlobal('fetch', fetch);
  s.delegate.mockImplementationOnce((target, context, options) => {
    const { compat: _compat, ...anthropic } = target;
    return streamAnthropic(
      { ...anthropic, api: 'anthropic-messages' },
      normalizeContext(context),
      { ...options, apiKey: 'fixture-key', maxRetries: 0 },
    );
  });
  expect((await s.result(1)).result.model).toBe('sol');
  expect(fetch).toHaveBeenCalledOnce();
  expect(s.calls()).toEqual(['opus', 'sol']);
});

it('uses an independent fallback until the shared Claude window resets', async () => {
  const now = clock();
  const s = fixture();
  const reset = now + 120_000;
  s.delegate.mockImplementationOnce((target, _context, options) => {
    void options?.onResponse?.(
      {
        status: 429,
        headers: {
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-representative-claim': 'five_hour',
          'anthropic-ratelimit-unified-reset': String(reset / 1000),
        },
      },
      target,
    );
    return events(rejected('Claude plan limit'));
  });
  expect((await s.result(1)).result.model).toBe('sol');
  expect((await s.result(2)).result.model).toBe('sol');
  expect(s.calls()).toEqual(['opus', 'sol', 'sol']);
  vi.setSystemTime(reset);
  expect((await s.result(3)).result.model).toBe('opus');
});

it('counts only quota exclusions, observes the actual fallback and exposes detached unexpired holds', async () => {
  const now = clock();
  const s = fixture();
  required(s.state.currentConfig.models).alternate = {
    model: 'openai-work/sol',
    billing: 'credits',
  };
  s.state.thinkingByProfile.balanced = { medium: 'low' };
  s.delegate.mockReturnValueOnce(
    events(
      rejected('429 {"code":"subscription_sharing_usage_limit_exceeded"}'),
    ),
  );
  await s.result(1);
  const first = snapshotDecision(required(s.state.lastDecision));
  expect(first.generation).toMatchObject({
    billing: 'credits',
    quotaHeld: true,
    effortOverride: true,
    attempts: 2,
  });
  expect(first.observation?.selectionMatched).toBe(false);
  const holds = required(s.state.getActiveHolds);
  expect(holds()).toMatchObject([
    { kind: 'quota', scope: 'Shared quota', scopeType: 'shared' },
  ]);
  required(holds()[0]).until = 0;
  delete s.state.thinkingByProfile.balanced;
  await s.result(2);
  const second = snapshotDecision(required(s.state.lastDecision));
  expect(second.generation).toMatchObject({
    billing: 'credits',
    quotaHeld: true,
    effortOverride: false,
    attempts: 1,
  });
  expect(second.observation?.selectionMatched).toBe(true);
  vi.setSystemTime(now + 15 * 60_000);
  expect(holds()).toEqual([]);
  s.delegate.mockReturnValueOnce(events(rejected('503 busy')));
  await s.result(3);
  await s.result(4);
  const last = snapshotDecision(required(s.state.lastDecision));
  expect(holds()).toMatchObject([
    { kind: 'capacity', scope: 'claude-work/opus', scopeType: 'model' },
  ]);
  expect(last.generation?.quotaHeld).toBe(false);
  expect(s.calls()).toEqual(['opus', 'sol', 'sol', 'opus', 'sonnet', 'sonnet']);
  expect(aggregateDecisions([first, second, last])).toMatchObject({
    quota: { observed: 3, held: 2 },
    generation: {
      byBilling: [
        { key: 'unknown', known: 2 },
        { key: 'credits', known: 1 },
      ],
    },
    overrides: { effortObserved: 3, effort: 1 },
  });
});

const conflictingAliases = (reverse: boolean) => {
  const primary = {
    opus: { model: 'claude-work/opus', quotaGroup: 'private-X' },
  };
  const alternate = {
    alias: { model: 'claude-work/opus', quotaGroup: 'private-Y' },
  };
  return {
    ...(reverse ? { ...alternate, ...primary } : { ...primary, ...alternate }),
    omitted: { model: 'claude-work/opus' },
    sonnet: { model: 'claude-work/sonnet', quotaGroup: 'private-X' },
    sol: { model: 'openai-work/sol', quotaGroup: 'private-Y' },
    'claude-work/opus': { model: 'valar/deepseek', quotaGroup: 'private-Z' },
  };
};

it.each([false, true])(
  'skips both declared quota peers but not an independent fallback until expiry (reverse: %s)',
  async (reverse) => {
    const now = clock();
    const s = fixture();
    const { config, warnings } = normalizeConfig({
      models: conflictingAliases(reverse),
      profiles: {
        balanced: {
          medium: {
            model: 'omitted',
            fallbacks: ['sonnet', 'openai-work/sol', 'valar/deepseek'],
          },
        },
      },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings.join()).not.toMatch(/private-|opus|alias\b/);
    s.state.currentConfig = config;
    s.delegate.mockReturnValueOnce(
      events(
        rejected('429 {"code":"subscription_sharing_usage_limit_exceeded"}'),
      ),
    );
    expect((await s.result(1)).result.model).toBe('deepseek');
    expect((await s.result(2)).result.model).toBe('deepseek');
    vi.setSystemTime(now + 15 * 60_000);
    expect((await s.result(3)).result.model).toBe('opus');
    expect(s.calls()).toEqual(['opus', 'deepseek', 'deepseek', 'opus']);
  },
);

it.each(['direct', 'normalized', 'reloaded'] as const)(
  'checks every exact-model membership and clears only expired streaks on success (%s)',
  (source) => {
    const raw = { models: conflictingAliases(false), profiles: {} };
    const normalized = normalizeConfig(raw).config;
    const config =
      source === 'direct'
        ? raw
        : source === 'normalized'
          ? normalized
          : normalizeConfig(JSON.parse(JSON.stringify(normalized))).config;
    let now = 1_000_000;
    const holds = createProviderHolds(() => now);
    const quota = { kind: 'quota', shared: true } as const;
    const first = now + 15 * 60_000;
    holds.record(config, 'opus', { kind: 'capacity' });
    expect(holds.lookup(config, 'alias')?.kind).toBe('capacity');
    expect(holds.lookup(config, 'sonnet')).toBeUndefined();
    expect(holds.lookup(config, 'sol')).toBeUndefined();
    holds.record(config, 'claude-work/sonnet', quota);
    expect(holds.lookup(config, 'alias')?.until).toBe(first);
    expect(holds.lookup(config, 'openai-work/sol')).toBeUndefined();
    now += 1000;
    holds.record(config, 'openai-work/sol', quota);
    expect(holds.lookup(config, 'claude-work/opus')?.until).toBe(first + 1000);
    now = first;
    holds.success('omitted', now, config);
    expect(holds.lookup(config, 'opus')?.until).toBe(first + 1000);
    now += 1000;
    expect(holds.lookup(config, 'alias')).toBeUndefined();
    expect(holds.record(config, 'alias', quota)?.until).toBe(now + 30 * 60_000);
    expect(holds.lookup(config, 'sonnet')?.until).toBe(now + 15 * 60_000);
    expect(holds.lookup(config, 'sol')?.until).toBe(now + 30 * 60_000);
    expect(holds.lookup(config, 'valar/deepseek')).toBeUndefined();
    now += 30 * 60_000;
    holds.success('claude-work/opus', now, config);
    expect(holds.record(config, 'omitted', quota)?.until).toBe(
      now + 15 * 60_000,
    );
  },
);

it('holds only validated group declarations and keeps a longer model cooldown separate', () => {
  const { config, warnings } = normalizeConfig({
    models: {
      ...conflictingAliases(false),
      'private-invalid': {
        model: 'claude-work/opus',
        quotaGroup: 'private-Z ',
        quotaGroups: ['private-Z'],
      },
    },
  });
  expect(warnings.join()).not.toMatch(/private-|opus/);
  let now = 1_000_000;
  const holds = createProviderHolds(() => now);
  const hold = holds.record(config, 'alias', {
    kind: 'billing',
    shared: true,
    retryAt: now + 5000,
  });
  expect(hold?.scope).not.toMatch(/private-|opus|alias/);
  holds.record(config, 'opus', { kind: 'capacity' });
  expect(holds.lookup(config, 'sonnet')?.kind).toBe('billing');
  expect(holds.lookup(config, 'sol')?.kind).toBe('billing');
  expect(holds.lookup(config, 'valar/deepseek')).toBeUndefined();
  now += 5000;
  expect(holds.lookup(config, 'sonnet')).toBeUndefined();
  expect(holds.lookup(config, 'sol')).toBeUndefined();
  expect(holds.lookup(config, 'omitted')?.kind).toBe('capacity');
});

it('treats an ambiguous 429 as a target hold even when models share a quota group', async () => {
  const now = clock();
  const s = fixture();
  s.delegate.mockImplementationOnce((target, _context, options) => {
    void options?.onResponse?.(
      {
        status: 429,
        headers: { 'retry-after': new Date(now + 30_000).toUTCString() },
      },
      target,
    );
    return events(rejected('throttled'));
  });
  expect((await s.result(1)).result.model).toBe('sonnet');
  expect((await s.result(2)).result.model).toBe('sonnet');
  vi.setSystemTime(now + 30_000);
  expect((await s.result(3)).result.model).toBe('opus');
  expect(s.calls()).toEqual(['opus', 'sonnet', 'sonnet', 'opus']);
});

it('records a hold after output without replaying the response', async () => {
  const s = fixture();
  const partial = message({ content: [{ type: 'text', text: 'partial' }] });
  s.delegate.mockReturnValueOnce(
    events(
      { type: 'text_delta', contentIndex: 0, delta: 'partial', partial },
      rejected('529 overloaded_error'),
    ),
  );
  const { result } = await s.result(1);
  expect(result.stopReason).toBe('error');
  expect(isRetryableAssistantError(result)).toBe(false);
  expect(s.calls()).toEqual(['opus']);
  expect((await s.result(2)).result.model).toBe('sonnet');
  expect(s.calls()).toEqual(['opus', 'sonnet']);
});

it('captures a rejected window on the real Anthropic SDK error path', async () => {
  const now = clock();
  const fetch = vi.fn<typeof globalThis.fetch>(() =>
    Promise.resolve(
      Response.json(
        { error: { type: 'rate_limit_error', message: 'Quota fixture' } },
        {
          status: 429,
          headers: {
            'retry-after': '90',
            'anthropic-ratelimit-unified-status': 'rejected',
            'anthropic-ratelimit-unified-5h-status': 'rejected',
            'anthropic-ratelimit-unified-5h-reset': String(
              (now + 120_000) / 1000,
            ),
            'anthropic-ratelimit-unified-7d-status': 'rejected',
            'anthropic-ratelimit-unified-7d-reset': String(
              (now + 300_000) / 1000,
            ),
          },
        },
      ),
    ),
  );
  const onResponse = vi.fn();
  const observed = observeDelegateFailure('anthropic-messages', {
    apiKey: 'fixture-key',
    fetch,
    maxRetries: 0,
    onResponse,
  });
  const { compat: _compat, ...target } = model('opus');
  const result = await streamAnthropic(
    { ...target, api: 'anthropic-messages', provider: 'claude-work' },
    normalizeContext(userContext()),
    observed.options,
  ).result();
  expect(fetch).toHaveBeenCalledOnce();
  expect(onResponse).not.toHaveBeenCalled();
  expect(result.stopReason).toBe('error');
  expect(observed.classify(result.errorMessage)).toEqual({
    kind: 'quota',
    shared: true,
    retryAt: now + 300_000,
  });
});

it('does not hold Sonnet for an Opus-only window', async () => {
  const now = clock();
  const s = fixture();
  s.delegate.mockImplementationOnce((target, _context, options) => {
    void options?.onResponse?.(
      {
        status: 429,
        headers: {
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-representative-claim': 'seven_day_opus',
          'anthropic-ratelimit-unified-reset': String((now + 120_000) / 1000),
        },
      },
      target,
    );
    return events(rejected('failed'));
  });
  expect((await s.result(1)).result.model).toBe('sonnet');
  expect((await s.result(2)).result.model).toBe('sonnet');
  expect(s.calls()).toEqual(['opus', 'sonnet', 'sonnet']);
});

it('does not send a request to another provider after a known auth or context error', async () => {
  const s = fixture();
  for (const error of ['401 Unauthorized', '400 prompt is too long']) {
    s.delegate.mockReturnValueOnce(events(rejected(error)));
    expect((await s.result(1)).result).toMatchObject({
      stopReason: 'error',
      errorMessage: error,
    });
  }
  expect(s.calls()).toEqual(['opus', 'opus']);
});

it('fails quickly without triggering Pi auto-retry when all targets are held', async () => {
  const s = fixture();
  s.delegate.mockImplementation(() =>
    events(rejected('503 upstream overloaded')),
  );
  const { result } = await s.result(1);
  expect(result.errorMessage).toContain('cooling down');
  expect(isRetryableAssistantError(result)).toBe(false);
  expect((await s.result(2)).result.errorMessage).toContain('On hold');
  expect(s.calls()).toEqual(['opus', 'sonnet', 'sol', 'deepseek']);
});

it('clears the cooldown streak only when that model succeeds after expiry', () => {
  const now = clock();
  const config = fixture().state.currentConfig;
  const holds = createProviderHolds();
  const ref = 'claude-work/opus';
  expect(holds.record(config, ref, { kind: 'capacity' })?.until).toBe(
    now + 15_000,
  );
  vi.setSystemTime(now + 15_000);
  expect(holds.record(config, ref, { kind: 'capacity' })?.until).toBe(
    now + 45_000,
  );
  holds.success(ref, now);
  expect(holds.lookup(config, ref)).toBeDefined();
  vi.setSystemTime(now + 45_000);
  holds.success(ref, Date.now());
  expect(holds.record(config, ref, { kind: 'capacity' })?.until).toBe(
    now + 60_000,
  );
});

it('keeps quota unknown and billing blocked without retaining provider messages', async () => {
  const now = clock();
  const s = fixture();
  const opus = 'claude-work/opus';
  const config = s.state.currentConfig;
  const holds = createProviderHolds();
  const malformed = observeDelegateFailure('anthropic-messages', {});
  await malformed.options.onResponse?.(
    {
      status: 429,
      headers: {
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-representative-claim': 'seven_day',
        'anthropic-ratelimit-unified-reset': 'nonsense',
        'retry-after': 'bogus',
      },
    },
    model('opus'),
  );
  const quota = holds.record(
    config,
    opus,
    malformed.classify('private provider details'),
  );
  expect(quota).toMatchObject({ resetKnown: false, until: now + 15 * 60_000 });
  expect(JSON.stringify(quota)).not.toContain('private provider details');
  const billing = observeDelegateFailure('openai-responses', {});
  const failure = billing.classify(
    '429 {"error":{"code":"billing_hard_limit_reached"}}',
  );
  expect(holds.record(config, opus, failure)).toMatchObject({
    kind: 'billing',
    until: Infinity,
  });
  vi.setSystemTime(now + 24 * 60 * 60_000);
  expect(holds.lookup(config, 'claude-work/sonnet')?.kind).toBe('billing');
});

it('uses the final provider if the independent first backup is also unavailable', async () => {
  const now = clock();
  const s = fixture();
  s.delegate
    .mockImplementationOnce((target, _context, options) => {
      void options?.onResponse?.(
        {
          status: 429,
          headers: {
            'retry-after': '300',
            'anthropic-ratelimit-unified-status': 'rejected',
            'anthropic-ratelimit-unified-representative-claim':
              'seven_day_opus',
            'anthropic-ratelimit-unified-5h-status': 'rejected',
            'anthropic-ratelimit-unified-5h-reset': String(
              (now + 90_000) / 1000,
            ),
          },
        },
        target,
      );
      return events(rejected('Claude plan limit'));
    })
    .mockReturnValueOnce(events(rejected('503 unavailable')));
  expect((await s.result(1)).result.model).toBe('deepseek');
  expect((await s.result(2)).result.model).toBe('deepseek');
  expect(s.calls()).toEqual(['opus', 'sol', 'deepseek', 'deepseek']);
  vi.setSystemTime(now + 90_000);
  expect((await s.result(3)).result.model).toBe('sonnet');
  vi.setSystemTime(now + 300_000);
  expect((await s.result(4)).result.model).toBe('opus');
});

it('backs off confirmed shared quota failures and clears only on a matching post-expiry success', () => {
  const config = fixture().state.currentConfig;
  let now = 1_000_000;
  const holds = createProviderHolds(() => now);
  const opus = 'claude-work/opus';
  const sonnet = 'claude-work/sonnet';
  const quota = observeDelegateFailure('openai-responses', {}).classify(
    '429 {"code":"subscription_sharing_usage_limit_exceeded"}',
  );
  const record = () => holds.record(config, opus, quota);
  for (const minutes of [15, 30, 60, 120, 120]) {
    const end = now + minutes * 60_000;
    expect(record()).toMatchObject({
      kind: 'quota',
      scope: 'Shared quota',
      until: end,
      resetKnown: false,
    });
    expect(holds.lookup(config, sonnet)?.until).toBe(end);
    expect(holds.lookup(config, 'openai-work/sol')).toBeUndefined();
    holds.success(sonnet, now, config);
    now = end;
    expect(holds.lookup(config, opus)).toBeUndefined();
  }
  holds.success(sonnet, now, config);
  expect(record()?.until).toBe(now + 15 * 60_000);
});

it('never counts a substituted answer as a successful quota recovery', async () => {
  const now = clock();
  const s = fixture();
  const quota = () =>
    events(
      rejected('429 {"type":"subscription_sharing_usage_limit_exceeded"}'),
    );
  s.delegate.mockReturnValueOnce(quota());
  await s.result(1);
  vi.setSystemTime(now + 15 * 60_000);
  s.delegate.mockReturnValueOnce(
    events({
      type: 'done',
      reason: 'stop',
      message: message({
        provider: 'claude-work',
        model: 'opus',
        responseModel: 'sonnet',
      }),
    }),
  );
  await s.result(2);
  s.delegate.mockReturnValueOnce(quota());
  await s.result(3);
  vi.setSystemTime(now + 30 * 60_000);
  await s.result(4);
  vi.setSystemTime(now + 45 * 60_000);
  await s.result(5);
  expect(s.calls()).toEqual([
    'opus',
    'sol',
    'opus',
    'opus',
    'sol',
    'sol',
    'opus',
  ]);
});

it.each([
  '0',
  'not a date',
  '99999999999',
  'Thu, 03 Dec 2026 10:00:00 GMT trailing',
  '90',
])(
  'requires credible timing to expire hard billing holds: %s',
  async (retryAfter) => {
    let time = Date.UTC(2026, 10, 19, 12);
    const now = () => time;
    const config = fixture().state.currentConfig;
    const holds = createProviderHolds(now);
    const evidence = observeDelegateFailure('openai-responses', {}, now);
    await evidence.options.onResponse?.(
      { status: 402, headers: { 'Retry-After': retryAfter } },
      model(),
    );
    const hold = holds.record(
      config,
      'claude-work/opus',
      evidence.classify('{"code":"credit_balance_too_low"}'),
    );
    const timed = retryAfter === '90';
    expect(hold).toMatchObject({
      kind: 'billing',
      resetKnown: timed,
      until: timed ? time + 90_000 : Infinity,
    });
    time += 90_000;
    expect(holds.lookup(config, 'claude-work/sonnet')?.kind).toBe(
      timed ? undefined : 'billing',
    );
  },
);

it('auth rejection wins over conflicting shared plan headers', async () => {
  const s = fixture();
  s.delegate.mockImplementationOnce((target, _context, options) => {
    void options?.onResponse?.(
      {
        status: 429,
        headers: {
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-representative-claim': 'five_hour',
        },
      },
      target,
    );
    return events(rejected('{"type":"authentication_error"}'));
  });
  expect((await s.result(1)).result.stopReason).toBe('error');
  await s.result(2);
  expect(s.calls()).toEqual(['opus', 'opus']);
});

it('does not start a hold or replay on a thrown abort after limit headers', async () => {
  const s = fixture();
  s.delegate.mockImplementationOnce((target, _context, options) => {
    void options?.onResponse?.(
      { status: 429, headers: { 'retry-after': '90' } },
      target,
    );
    throw new DOMException('cancelled', 'AbortError');
  });
  expect((await s.result(1)).result.stopReason).toBe('aborted');
  await s.result(2);
  expect(s.calls()).toEqual(['opus', 'opus']);
});

it('does not replay if an adapter emits completed text without prior deltas', async () => {
  const s = fixture();
  s.delegate.mockReturnValueOnce(
    events(
      {
        type: 'text_end',
        contentIndex: 0,
        content: 'partial',
        partial: message(),
      },
      rejected('429 overloaded'),
    ),
  );
  const { result } = await s.result(1);
  expect(isRetryableAssistantError(result)).toBe(false);
  expect(result.stopReason).toBe('error');
  expect(s.calls()).toEqual(['opus']);
});
