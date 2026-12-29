import type { Api, CacheRetention, Model } from '@earendil-works/pi-ai';
import type {
  CachePolicy,
  EffortCacheSharing,
  GenerationDiagnostics,
  RoutePair,
} from '../types';
import { isCount, priceTokens } from './tariff';

export interface CacheTarget {
  model: Model<Api>;
  thinking: RoutePair['thinking'];
  effortCacheSharing?: EffortCacheSharing | undefined;
  cache?: CachePolicy | undefined;
  retention?: CacheRetention | undefined;
}

export type CachePricingTarget = Pick<
  CacheTarget,
  'model' | 'cache' | 'retention'
>;

export const cachePolicy = (target: CachePricingTarget): CachePolicy => {
  const { cache, retention = 'short', model } = target;
  if (retention === 'none' || cache?.mode === 'disabled')
    return { mode: 'disabled' };
  // Pi's public promptCache values are seconds. A declared limit can shorten them.
  const seconds = model.promptCache?.[retention];
  const lifetime = Math.min(
    cache?.lifetimeMs ?? Infinity,
    seconds === undefined ? Infinity : seconds * 1000,
  );
  return {
    mode: cache?.mode ?? 'unknown',
    lifetimeMs: isCount(lifetime) ? lifetime : undefined,
    lookbackRequests: cache?.lookbackRequests,
  };
};

/** Match Pi's Anthropic request option, not lifetimes inferred from a model ID. */
export const usesOneHourWrites = ({
  model,
  retention,
}: CachePricingTarget): boolean =>
  retention === 'long' &&
  model.api === 'anthropic-messages' &&
  (!model.compat ||
    !('supportsLongCacheRetention' in model.compat) ||
    model.compat.supportsLongCacheRetention !== false);

export const cacheScope = ({
  model,
  thinking,
  effortCacheSharing,
}: CacheTarget): string =>
  JSON.stringify([
    model.provider,
    model.id,
    effortCacheSharing === 'shared' ? null : thinking,
  ]);

export interface CacheReuse {
  readTokens: number;
  laterHitRate?: number | undefined;
  /** Additional incumbent reads lost on return versus uninterrupted stay. */
  returnLossTokens?: number | undefined;
}

type CacheCondition =
  | 'disabled'
  | 'cold'
  | 'expired'
  | 'lookback'
  | 'unknown'
  | 'recent'
  | 'learned';
export interface CacheEstimate extends CacheReuse {
  condition: CacheCondition;
  reusableTokens: number;
  observedReadTokens: number;
  observedWriteTokens: number;
  ageMs?: number | undefined;
  awayRequests?: number | undefined;
  samples: number;
  hitRate?: number | undefined;
}

export interface CacheProjection {
  horizonRequests: number;
  /** Both times are needed for a time-based return comparison. */
  returnAfterMs?: number | undefined;
  stayAgeMs?: number | undefined;
}

interface Bucket {
  hits: number;
  misses: number;
  samples: number;
}
interface Entry {
  at: number;
  request: number;
  lifetimeMs: number | undefined;
  prefix: number;
  reads: number;
  writes: number;
  buckets: Map<string, Bucket>;
}

const MAX_SCOPES = 64;
const MIN_SAMPLES = 3;
const DECAY = 0.8;

// Separate time and intervening successful requests. Unknown TTL is not infinite.
const bucketKey = (age: number, away: number, ttl: number | undefined) => {
  const time =
    ttl === undefined
      ? age < 60_000
        ? 'short'
        : 'long'
      : age < ttl / 2
        ? 'early'
        : 'late';
  const distance = away <= 1 ? away : away <= 4 ? '2-4' : '5+';
  return `${time}:${distance}`;
};
const hitRate = (bucket?: Bucket): number | undefined =>
  bucket && bucket.samples >= MIN_SAMPLES
    ? bucket.hits / (bucket.hits + bucket.misses)
    : undefined;

const estimateEntry = (
  policy: CachePolicy,
  entry: Entry | undefined,
  prefix: number,
  now: number,
  request: number,
  projection?: CacheProjection,
): CacheEstimate => {
  const empty = {
    reusableTokens: 0,
    observedReadTokens: 0,
    observedWriteTokens: 0,
    samples: 0,
    readTokens: 0,
  };
  if (policy.mode === 'disabled') return { ...empty, condition: 'disabled' };
  if (!entry) return { ...empty, condition: 'cold' };
  const ageMs = now - entry.at;
  const awayRequests = request - entry.request;
  if (ageMs < 0 || !isCount(prefix)) return { ...empty, condition: 'unknown' };
  const ttl = entry.lifetimeMs;
  const reusableTokens = Math.min(prefix, entry.prefix);
  const laterHitRate = hitRate(
    entry.buckets.get(bucketKey(0, 0, policy.lifetimeMs)),
  );
  const stats = {
    ...empty,
    laterHitRate,
    ageMs,
    awayRequests,
    reusableTokens,
    observedReadTokens: entry.reads,
    observedWriteTokens: entry.writes,
  };
  if (ttl !== undefined && ageMs >= ttl)
    return { ...stats, condition: 'expired' };
  const limit = policy.lookbackRequests;
  if (limit !== undefined && awayRequests > limit)
    return { ...stats, condition: 'lookback' };
  const bucket = entry.buckets.get(bucketKey(ageMs, awayRequests, ttl));
  const rate = hitRate(bucket);
  const recent = ttl !== undefined && reusableTokens > 0;
  const readTokens = Math.floor(reusableTokens * (rate ?? (recent ? 1 : 0)));
  const estimate: CacheEstimate = {
    ...stats,
    condition: rate !== undefined ? 'learned' : recent ? 'recent' : 'unknown',
    samples: bucket?.samples ?? 0,
    hitRate: rate,
    readTokens,
  };
  if (!projection || !readTokens) return estimate;
  const { horizonRequests, returnAfterMs, stayAgeMs } = projection;
  if (!isCount(horizonRequests) || horizonRequests < 1) return estimate;
  const loss = (stay: number, back: number) =>
    Math.min(readTokens, Math.floor(reusableTokens * Math.max(0, stay - back)));
  const distance = awayRequests + horizonRequests;
  const beyondLimit = limit !== undefined && distance > limit;
  // No inferred wall time from request counts. Isolate lookback if times are absent.
  if (returnAfterMs === undefined && stayAgeMs === undefined) {
    if (beyondLimit) estimate.returnLossTokens = loss(laterHitRate ?? 1, 0);
    return estimate;
  }
  if (
    returnAfterMs === undefined ||
    stayAgeMs === undefined ||
    !isCount(returnAfterMs) ||
    !isCount(stayAgeMs) ||
    stayAgeMs > returnAfterMs
  )
    return estimate;
  const returnAge = ageMs + returnAfterMs;
  const stayTtl = policy.lifetimeMs;
  if (stayTtl !== undefined && stayAgeMs >= stayTtl) return estimate;
  const stay =
    hitRate(entry.buckets.get(bucketKey(stayAgeMs, 0, stayTtl))) ?? 1;
  const back =
    beyondLimit || (ttl !== undefined && returnAge >= ttl)
      ? 0
      : hitRate(entry.buckets.get(bucketKey(returnAge, distance, ttl)));
  if (back !== undefined) estimate.returnLossTokens = loss(stay, back);
  return estimate;
};

export interface CacheLoss {
  cause: 'expired' | 'lookback' | 'model-switch' | 'effort-switch' | 'unknown';
  tokens: number;
  /** Catalog comparisons with reads. The write premium may overlap the loss. */
  lossUsd: number | undefined;
  writePremiumUsd: number | undefined;
}

const cacheLoss = (
  target: CacheTarget,
  generation: GenerationDiagnostics,
  reusable: number,
  cause: CacheLoss['cause'],
  longWrites = 0,
): CacheLoss => {
  const {
    inputTokens: input,
    cacheWriteTokens: cacheWrite,
    cacheReadTokens: cacheRead,
    outputTokens: output,
  } = generation;
  const tokens = Math.max(0, reusable - cacheRead);
  const price = (writes: number, misses: number) => {
    if (!isCount(longWrites) || longWrites > cacheWrite) return;
    // A partial loss cannot identify which writes were long-lived in a mixed batch.
    if (
      writes > 0 &&
      writes < cacheWrite &&
      longWrites > 0 &&
      longWrites < cacheWrite
    )
      return;
    return priceTokens(target.model, {
      input: input - misses,
      cacheRead: cacheRead + writes + misses,
      cacheWrite: cacheWrite - writes,
      cacheWrite1h: Math.max(0, longWrites - writes),
      output,
    });
  };
  const actual = price(0, 0);
  const premium = (alternative: number | undefined) =>
    actual === undefined || alternative === undefined
      ? undefined
      : Math.max(0, actual - alternative);
  const lostWrites = Math.min(tokens, cacheWrite);
  return {
    cause,
    tokens,
    lossUsd: premium(price(lostWrites, tokens - lostWrites)),
    writePremiumUsd: premium(price(cacheWrite, 0)),
  };
};

interface CacheRequest {
  owner: string | undefined;
  branch: readonly string[];
  nowMs: number;
  cut?: 'history' | 'compaction' | undefined;
}
type CacheOutcome =
  | { status: 'failed' | 'aborted' | 'stale' }
  | {
      status: 'success';
      target: CacheTarget;
      generation: GenerationDiagnostics;
      nowMs: number;
      prefixTokens?: number | undefined;
      cacheWrite1h?: number | undefined;
    };

/** One tracker per runtime. Begin once per generation, not per candidate or retry. */
export const createCacheTracker = () => {
  const entries = new Map<string, Entry>();
  let anchor: { owner: string; index: number; id: string } | undefined;
  let request = 0;
  let active: symbol | undefined;
  let last: { key: string; provider: string; id: string } | undefined;
  const reset = () => {
    entries.clear();
    request = 0;
    active = undefined;
    anchor = undefined;
    last = undefined;
  };
  const begin = ({ owner, branch, nowMs, cut }: CacheRequest) => {
    const id = branch.at(-1);
    if (
      cut ||
      !owner ||
      !id ||
      !isCount(nowMs) ||
      anchor?.owner !== owner ||
      branch[anchor.index] !== anchor.id
    )
      reset();
    const ticket = Symbol();
    if (owner && id && isCount(nowMs)) {
      anchor = { owner, index: branch.length - 1, id };
      active = ticket;
    }
    const estimate = (
      target: CacheTarget,
      prefixTokens: number,
      projection?: CacheProjection,
      atMs = nowMs,
    ) =>
      estimateEntry(
        cachePolicy(target),
        active === ticket ? entries.get(cacheScope(target)) : undefined,
        prefixTokens,
        atMs,
        request,
        projection,
      );
    const complete = (outcome: CacheOutcome): CacheLoss | undefined => {
      if (active !== ticket) return undefined;
      active = undefined;
      if (outcome.status !== 'success') return undefined;
      const { target, generation, nowMs: at } = outcome;
      const {
        inputTokens: input,
        cacheReadTokens: reads,
        cacheWriteTokens: writes,
        outputTokens: output,
      } = generation;
      const prompt = input + reads + writes;
      const prefix = Math.min(prompt, outcome.prefixTokens ?? prompt);
      if (
        generation.modelMismatch ||
        (generation.delegatedThinking !== undefined &&
          generation.delegatedThinking !== target.thinking) ||
        generation.contextTruncated ||
        !isCount(generation.attempts) ||
        generation.attempts === 0 ||
        ![input, reads, writes, output, prompt, prefix, at].every(isCount) ||
        at < nowMs
      ) {
        reset();
        return undefined;
      }
      const policy = cachePolicy(target);
      const key = cacheScope(target);
      const previous = entries.get(key);
      const prior = estimateEntry(policy, previous, prefix, nowMs, request);
      request++;
      entries.delete(key);
      if (policy.mode === 'disabled') {
        last = undefined;
        return undefined;
      }
      const buckets = previous?.buckets ?? new Map<string, Bucket>();
      const { reusableTokens, condition, ageMs, awayRequests } = prior;
      if (
        previous &&
        reusableTokens &&
        ageMs !== undefined &&
        awayRequests !== undefined &&
        condition !== 'expired' &&
        condition !== 'lookback'
      ) {
        const index = bucketKey(ageMs, awayRequests, previous.lifetimeMs);
        const bucket = buckets.get(index) ?? { hits: 0, misses: 0, samples: 0 };
        const share = Math.min(1, reads / reusableTokens);
        buckets.set(index, {
          hits: bucket.hits * DECAY + share,
          misses: bucket.misses * DECAY + 1 - share,
          samples: Math.min(Number.MAX_SAFE_INTEGER, bucket.samples + 1),
        });
      }
      const moved = last && last.key !== key ? last : undefined;
      const cause =
        condition === 'expired' || condition === 'lookback'
          ? condition
          : moved
            ? moved.provider === target.model.provider &&
              moved.id === target.model.id
              ? 'effort-switch'
              : 'model-switch'
            : 'unknown';
      const baseline = moved
        ? Math.min(prefix, entries.get(moved.key)?.prefix ?? 0)
        : 0;
      const loss = cacheLoss(
        target,
        generation,
        Math.max(baseline, reusableTokens),
        cause,
        outcome.cacheWrite1h,
      );
      last = { key, provider: target.model.provider, id: target.model.id };
      entries.set(key, {
        at,
        request,
        lifetimeMs: policy.lifetimeMs,
        reads,
        writes,
        buckets,
        prefix:
          policy.mode === 'automatic'
            ? prefix
            : Math.min(prefix, reads + writes),
      });
      const oldest = entries.keys().next().value;
      if (entries.size > MAX_SCOPES && oldest !== undefined)
        entries.delete(oldest);
      return loss;
    };
    return { estimate, complete };
  };
  return { begin, reset };
};
