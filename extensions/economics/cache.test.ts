import { describe, expect, it } from 'vitest';
import { model, required } from '../test/fixtures';
import type { GenerationDiagnostics } from '../types';
import { type CacheTarget, cachePolicy, createCacheTracker } from './cache';

const base: CacheTarget = {
  model: model('one', {
    promptCache: { short: 5, long: 60 },
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  }),
  thinking: 'medium',
  cache: { mode: 'explicit' },
};
const other: CacheTarget = {
  ...base,
  model: { ...base.model, provider: 'two' },
};
const request = { owner: 'a', branch: ['root'], nowMs: 0 };
const generation: GenerationDiagnostics = {
  transition: 'initial',
  contextTruncated: false,
  attempts: 1,
  inputTokens: 200,
  outputTokens: 10,
  cacheReadTokens: 300,
  cacheWriteTokens: 500,
  reportedCostUsd: 100,
};
const success = {
  status: 'success',
  target: base,
  generation,
  nowMs: 0,
} as const;
const setup = (target = base) => {
  const tracker = createCacheTracker();
  const begin = (nowMs = 0) => tracker.begin({ ...request, nowMs });
  const complete = (nowMs = 0, actual = target, reads = 300) =>
    begin(nowMs).complete({
      ...success,
      nowMs,
      target: actual,
      generation: {
        ...generation,
        cacheReadTokens: reads,
        cacheWriteTokens: 800 - reads,
      },
    });
  complete();
  return { tracker, begin, complete };
};

describe('cachePolicy and scope', () => {
  it('withholds partial mixed-duration loss attribution but still prices all writes against reads', () => {
    const tracker = createCacheTracker();
    tracker.begin(request).complete({ ...success, prefixTokens: 400 });
    const loss = tracker
      .begin(request)
      .complete({ ...success, cacheWrite1h: 250 });
    expect(loss?.tokens).toBe(100);
    expect(loss?.lossUsd).toBeUndefined();
    expect(loss?.writePremiumUsd).toBeCloseTo(
      (250 * 4 + 250 * 2.5 - 500 * 0.1) / 1_000_000,
      10,
    );
  });

  it('uses seconds from the exact Pi retention, bounded by declared TTL', () => {
    expect(cachePolicy(base).lifetimeMs).toBe(5_000);
    expect(cachePolicy({ ...base, retention: 'long' }).lifetimeMs).toBe(60_000);
    expect(
      cachePolicy({
        ...base,
        retention: 'long',
        cache: { mode: 'automatic', lifetimeMs: 10_000 },
      }).lifetimeMs,
    ).toBe(10_000);
    expect(
      cachePolicy({ ...base, cache: { mode: 'explicit', lifetimeMs: 10_000 } })
        .lifetimeMs,
    ).toBe(5_000);
    expect(cachePolicy({ ...base, retention: 'none' })).toEqual({
      mode: 'disabled',
    });
    expect(cachePolicy({ model: model(), thinking: 'low' })).toMatchObject({
      mode: 'unknown',
      lifetimeMs: undefined,
    });
  });

  it('bounds reuse by both prefixes without reporting new writes as observed reads', () => {
    const { begin } = setup();
    const next = begin(4999);
    expect(next.estimate(base, 2_000)).toMatchObject({
      observedReadTokens: 300,
      observedWriteTokens: 500,
      readTokens: 800,
      reusableTokens: 800,
      condition: 'recent',
      ageMs: 4999,
      awayRequests: 0,
      samples: 0,
    });
    expect(next.estimate(base, 400).readTokens).toBe(400);
    expect(next.estimate(base, -1).condition).toBe('unknown');
    expect(begin(5000).estimate(base, 800)).toMatchObject({
      readTokens: 0,
      condition: 'expired',
    });
  });

  it('does not extend an earlier write by requesting a longer retention later', () => {
    const { begin } = setup();
    expect(
      begin(5000).estimate({ ...base, retention: 'long' }, 800).condition,
    ).toBe('expired');
    const long = setup({ ...base, retention: 'long' });
    expect(long.begin(5000).estimate(base, 800).readTokens).toBe(800);
  });

  it('includes ordinary automatic misses in the potential next prefix, never in observed writes', () => {
    const target: CacheTarget = { ...base, cache: { mode: 'automatic' } };
    const tracker = createCacheTracker();
    tracker.begin(request).complete({
      ...success,
      target,
      prefixTokens: 750,
      generation: {
        ...generation,
        inputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    });
    expect(tracker.begin(request).estimate(target, 900)).toMatchObject({
      readTokens: 750,
      observedReadTokens: 0,
      observedWriteTokens: 0,
    });
    const disabled = { ...target, retention: 'none' } as const;
    expect(tracker.begin(request).estimate(disabled, 900).condition).toBe(
      'disabled',
    );
    expect(
      tracker.begin(request).complete({ ...success, target: disabled }),
    ).toBeUndefined();
    expect(tracker.begin(request).estimate(target, 900).condition).toBe('cold');
  });

  it('keeps provider, model, runtime and effort separate unless sharing is explicit', () => {
    const { begin } = setup();
    const next = begin();
    for (const target of [
      other,
      { ...base, model: model('two') },
      { ...base, thinking: 'low' } as const,
      { ...base, thinking: 'low', effortCacheSharing: 'separate' } as const,
    ]) {
      expect(next.estimate(target, 800).condition).toBe('cold');
    }
    expect(
      createCacheTracker().begin(request).estimate(base, 800).condition,
    ).toBe('cold');
    const shared = { ...base, effortCacheSharing: 'shared' } as const;
    expect(
      setup(shared)
        .begin()
        .estimate({ ...shared, thinking: 'high' }, 800).readTokens,
    ).toBe(800);
  });

  it('counts intervening successes independently of age and expires only beyond lookback', () => {
    const target: CacheTarget = {
      ...base,
      cache: { mode: 'explicit', lookbackRequests: 1 },
    };
    const { begin, complete } = setup(target);
    complete(1, other);
    begin(2).complete({ status: 'failed' });
    expect(begin(3).estimate(target, 800)).toMatchObject({
      readTokens: 800,
      ageMs: 3,
      awayRequests: 1,
    });
    complete(3, other);
    expect(begin(3).estimate(target, 800)).toMatchObject({
      readTokens: 0,
      condition: 'lookback',
      ageMs: 3,
      awayRequests: 2,
    });
    expect(complete(4, target)?.cause).toBe('lookback');
  });
});

describe('cache learning and return scenarios', () => {
  it('waits for three comparable observations, then decays old hits and misses by 0.8', () => {
    const target = { ...base, model: model('unknown-ttl') };
    const { begin, complete } = setup(target);
    complete(1, target, 800);
    complete(2, target, 800);
    expect(begin(3).estimate(target, 800)).toMatchObject({
      samples: 2,
      readTokens: 0,
      hitRate: undefined,
      condition: 'unknown',
    });
    complete(3, target, 0);
    const learned = begin(4).estimate(target, 800);
    expect(learned).toMatchObject({
      samples: 3,
      readTokens: 472,
      condition: 'learned',
    });
    expect(learned.hitRate).toBeCloseTo((0.64 + 0.8) / (0.64 + 0.8 + 1), 10);
    complete(4, target, 400);
    expect(begin(5).estimate(target, 800).hitRate).toBeCloseTo(
      (0.512 + 0.64 + 0.5) / (0.512 + 0.64 + 0.8 + 1),
      10,
    );
    expect(begin(60_004).estimate(target, 800)).toMatchObject({
      samples: 0,
      readTokens: 0,
    });
  });

  it('separates early and late TTL buckets and return distances from uninterrupted uses', () => {
    const { begin, complete } = setup();
    for (let i = 0; i < 3; ++i) {
      complete(0, other);
      complete(0, base, 0);
    }
    const next = begin();
    expect(
      next.estimate(base, 800, {
        horizonRequests: 1,
        returnAfterMs: 20,
        stayAgeMs: 10,
      }),
    ).toMatchObject({ samples: 0, readTokens: 800, returnLossTokens: 800 });
    expect(
      next.estimate(base, 800, {
        horizonRequests: 2,
        returnAfterMs: 20,
        stayAgeMs: 10,
      }).returnLossTokens,
    ).toBeUndefined();
    complete(0, other);
    expect(begin(1).estimate(base, 800)).toMatchObject({
      samples: 3,
      hitRate: 0,
      readTokens: 0,
    });
    expect(begin(2500).estimate(base, 800)).toMatchObject({
      samples: 0,
      readTokens: 800,
    });
  });

  it('does not discount an already learned read share twice on return', () => {
    const limited = {
      ...base,
      cache: { mode: 'explicit', lookbackRequests: 1 },
    } as const;
    const { begin, complete } = setup(limited);
    for (let i = 0; i < 3; ++i) complete(0, limited, 400);
    expect(
      begin().estimate(limited, 800, { horizonRequests: 2 }),
    ).toMatchObject({ readTokens: 400, returnLossTokens: 400 });
    expect(begin(5000).estimate(limited, 800)).toMatchObject({
      readTokens: 0,
      laterHitRate: 0.5,
    });
  });

  it('requires independent elapsed evidence for TTL loss and compares it with stay', () => {
    const current = setup().begin(1000);
    const loss = (returnAfterMs?: number, stayAgeMs?: number) =>
      current.estimate(base, 800, {
        horizonRequests: 5,
        returnAfterMs,
        stayAgeMs,
      }).returnLossTokens;
    expect(loss()).toBeUndefined();
    expect(loss(4_000)).toBeUndefined();
    expect(loss(4_000, 5_000)).toBeUndefined();
    expect(loss(5_000, 5_000)).toBeUndefined();
    expect(loss(3_999, 100)).toBeUndefined();
    expect(loss(4_000, 100)).toBe(800);
    const limited = {
      ...base,
      cache: { mode: 'explicit', lookbackRequests: 2 },
    } as const;
    expect(
      current.estimate(limited, 800, { horizonRequests: 2 }).returnLossTokens,
    ).toBeUndefined();
    expect(
      current.estimate(limited, 800, { horizonRequests: 3 }).returnLossTokens,
    ).toBe(800);
  });

  it('reports bounded loss and write comparisons without duplicating or rewriting measured charges', () => {
    const { begin, complete } = setup();
    const observed = Object.freeze({ ...generation, attempts: 2 });
    const terminal = begin(5_000);
    const result = required(
      terminal.complete({ ...success, generation: observed, nowMs: 5000 }),
    );
    expect(result).toEqual({
      cause: 'expired',
      tokens: 500,
      lossUsd: expect.closeTo(0.0012, 10),
      writePremiumUsd: expect.closeTo(0.0012, 10),
    });
    expect(observed.reportedCostUsd).toBe(100);
    expect(terminal.complete(success)).toBeUndefined();
    expect(complete(5_001, other)?.cause).toBe('model-switch');
    expect(complete(5_002, { ...other, thinking: 'high' })?.cause).toBe(
      'effort-switch',
    );
    const unpriced = { ...base, model: model('unpriced') };
    expect(complete(5_003, unpriced)).toMatchObject({
      lossUsd: undefined,
      writePremiumUsd: undefined,
    });
  });

  it('evicts the least recently observed scope beyond 64 successful identities', () => {
    const { begin, complete } = setup();
    for (let i = 1; i < 64; ++i)
      complete(0, { ...base, model: model(`id-${i}`) });
    expect(begin().estimate(base, 800).condition).toBe('recent');
    complete(0, other);
    expect(begin().estimate(base, 800).condition).toBe('cold');
  });
});

describe('terminal and branch fencing', () => {
  it('preserves warmth only along native ancestry even with a shared root', () => {
    const { tracker } = setup();
    const next = tracker.begin({ ...request, branch: ['root', 'child'] });
    expect(next.estimate(base, 800).condition).toBe('recent');
    next.complete(success);
    expect(
      tracker
        .begin({ ...request, branch: ['root', 'sibling'] })
        .estimate(base, 800).condition,
    ).toBe('cold');
  });

  it.each(['failed', 'aborted', 'stale'] as const)(
    'ignores %s outcomes and superseded or reset callbacks',
    (status) => {
      const { tracker, begin } = setup();
      const superseded = begin();
      const live = begin();
      expect(
        superseded.complete({ ...success, target: other }),
      ).toBeUndefined();
      expect(live.estimate(other, 800).condition).toBe('cold');
      live.complete({ status });
      expect(begin().estimate(base, 800)).toMatchObject({
        samples: 0,
        awayRequests: 0,
      });
      const pending = begin();
      tracker.reset();
      expect(pending.complete(success)).toBeUndefined();
      expect(begin().estimate(base, 800).condition).toBe('cold');
    },
  );

  it.each([
    { owner: 'b' },
    { branch: ['side'] },
    { branch: [] },
    { owner: undefined },
    { cut: 'history' as const },
    { cut: 'compaction' as const },
  ])('clears learned state and warmth on %o', (change) => {
    const { tracker, complete } = setup();
    complete();
    expect(tracker.begin(request).estimate(base, 800).samples).toBe(1);
    const next = tracker.begin({ ...request, ...change });
    expect(next.estimate(base, 800)).toMatchObject({
      samples: 0,
      condition: 'cold',
    });
    next.complete(success);
    if (
      (!change.branch?.length && 'branch' in change) ||
      ('owner' in change && !change.owner)
    )
      expect(tracker.begin(request).estimate(base, 800).condition).toBe('cold');
  });

  it.each([
    { modelMismatch: true },
    { delegatedThinking: 'low' as const },
    { attempts: 0 },
    { contextTruncated: true },
    { cacheReadTokens: -1 },
    { outputTokens: Number.NaN },
  ])('withholds ambiguous or invalid terminal observations %o', (patch) => {
    const { begin } = setup();
    expect(
      begin().complete({ ...success, generation: { ...generation, ...patch } }),
    ).toBeUndefined();
    expect(begin().estimate(base, 800).condition).toBe('cold');
  });
});
