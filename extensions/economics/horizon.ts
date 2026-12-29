import type { Billing, CachePolicy, RouterSwitchPolicy } from '../types';
import {
  type CachePricingTarget,
  type CacheReuse,
  type CacheTarget,
  cachePolicy,
  cacheScope,
  usesOneHourWrites,
} from './cache';
import { isCost, isCount, requestPrice } from './tariff';

export interface PriceCandidate extends CacheTarget {
  billing?: Billing | undefined;
  outputScale?: number | undefined;
  reuse?: CacheReuse | undefined;
}
export interface Workload {
  contextTokens: number;
  /** Last comparable output volume and, if known, its evidence scale. */
  outputTokens: number;
  outputScale?: number | undefined;
  prefixTokens?: number | undefined;
  horizonRequests: number;
}
export interface HorizonPrice {
  mode: CachePolicy['mode'];
  billing: Billing;
  outputTokens: number;
  readTokens: number;
  firstUsd: number;
  laterUsd: number;
  coldUsd: number;
  /** Premium over reading those same tokens. Already included, never add again. */
  writePremiumUsd: number | undefined;
  laterWritePremiumUsd: number | undefined;
  /** Unknown cache only: preserve the lower unit price for exact break-even. */
  lowerRequestUsd?: number | undefined;
  lowerUsd: number;
  upperUsd: number;
}

/** Catalog input-only quote with a caller-selected amount of modeled reuse. */
export const priceInputAtReads = (
  candidate: CachePricingTarget,
  prompt: number,
  reads: number,
): number | undefined => {
  const { mode } = cachePolicy(candidate);
  const prefix = mode === 'disabled' ? 0 : prompt;
  return requestPrice(
    candidate.model,
    prompt,
    0,
    mode,
    prefix,
    Math.min(reads, prefix),
    usesOneHourWrites(candidate),
  );
};

const positive = (scale: number | undefined): scale is number =>
  isCost(scale) && scale > 0;

/** Fixed-size request scenarios. Unknown cache behavior spans reuse through a full miss. */
export const priceHorizon = (
  candidate: PriceCandidate,
  workload: Workload,
): HorizonPrice | undefined => {
  const { model, reuse, outputScale, billing = 'unknown' } = candidate;
  const {
    contextTokens: prompt,
    horizonRequests,
    prefixTokens = prompt,
  } = workload;
  const { mode } = cachePolicy(candidate);
  const output =
    positive(outputScale) && positive(workload.outputScale)
      ? Math.round(workload.outputTokens * (outputScale / workload.outputScale))
      : workload.outputTokens;
  if (
    ![
      prompt,
      prefixTokens,
      workload.outputTokens,
      output,
      horizonRequests,
    ].every(isCount) ||
    !prompt ||
    horizonRequests < 1 ||
    horizonRequests > 20
  )
    return undefined;
  const prefix = mode === 'disabled' ? 0 : Math.min(prompt, prefixTokens);
  const reads = reuse?.readTokens ?? 0;
  const laterRate = reuse?.laterHitRate ?? 1;
  if (!isCount(reads) || !isCost(laterRate) || laterRate > 1) return undefined;
  const readTokens = Math.min(prefix, reads);
  const oneHourWrites = usesOneHourWrites(candidate);
  const price = (read: number) =>
    requestPrice(model, prompt, output, mode, prefix, read, oneHourWrites);
  const coldUsd = price(0);
  const warm = price(prefix);
  if (coldUsd === undefined || warm === undefined) return undefined;
  const unknown = mode === 'unknown';
  const upper = Math.max(coldUsd, warm);
  const firstUsd = unknown ? upper : price(readTokens);
  const laterUsd = unknown ? upper : price(Math.floor(prefix * laterRate));
  if (firstUsd === undefined || laterUsd === undefined) return undefined;
  // Use identical arithmetic for both bounds so a tie cannot become a saving.
  const total = (first: number, later: number) =>
    first + (horizonRequests - 1) * later;
  const upperUsd = total(firstUsd, laterUsd);
  const lowerRequestUsd = unknown ? Math.min(coldUsd, warm) : undefined;
  const lowerUsd =
    lowerRequestUsd === undefined
      ? upperUsd
      : total(lowerRequestUsd, lowerRequestUsd);
  if (!isCost(upperUsd) || !isCost(lowerUsd)) return undefined;
  const premium = (usd: number) =>
    unknown ? undefined : mode === 'explicit' ? Math.max(0, usd - warm) : 0;
  return {
    mode,
    billing,
    outputTokens: output,
    readTokens: unknown ? 0 : readTokens,
    coldUsd,
    firstUsd,
    laterUsd,
    lowerRequestUsd,
    lowerUsd,
    upperUsd,
    writePremiumUsd: premium(firstUsd),
    laterWritePremiumUsd: premium(laterUsd),
  };
};

export interface SwitchEstimate {
  stay: HorizonPrice;
  move: HorizonPrice;
  firstDeltaUsd: number;
  laterDeltaUsd: number;
  horizonDeltaUsd: number;
  /** Additional requests after the first, undefined if no finite payback. */
  paybackRequests: number | undefined;
  returnPenaltyUsd: number | undefined;
  adjustedDeltaUsd: number | undefined;
  /** Policy comparison only; never a usage cost. */
  appliedSwitchUsd: number;
}

const returnPenalty = (
  current: PriceCandidate,
  workload: Workload,
  stay: HorizonPrice,
): number | undefined => {
  const loss = current.reuse?.returnLossTokens;
  if (
    loss === undefined ||
    !isCount(loss) ||
    !stay.readTokens ||
    stay.mode === 'unknown'
  )
    return undefined;
  const prompt = workload.contextTokens;
  const returning = requestPrice(
    current.model,
    prompt,
    stay.outputTokens,
    stay.mode,
    Math.min(prompt, workload.prefixTokens ?? prompt),
    Math.max(0, stay.readTokens - loss),
    usesOneHourWrites(current),
  );
  return returning === undefined
    ? undefined
    : Math.max(0, returning - stay.firstUsd);
};

const paybackRequests = (first: number, later: number): number | undefined => {
  if (first <= 0) return 0;
  if (later >= 0) return undefined;
  // Avoid an extra request at exact catalog break-even (0.105 / 0.015).
  const ratio = first / -later;
  const requests = Math.max(
    1,
    Math.ceil(ratio - Math.min(1e-8, ratio * Number.EPSILON * 4)),
  );
  return isCount(requests) ? requests : undefined;
};

/** Compare against the incumbent. Return risk is outside the one-way horizon. */
export const priceSwitch = (
  current: PriceCandidate,
  proposed: PriceCandidate,
  workload: Workload,
  returnRule: RouterSwitchPolicy['returnRule'] = 'shadow',
): SwitchEstimate | undefined => {
  const shared = cacheScope(current) === cacheScope(proposed);
  const reference = {
    ...workload,
    outputScale: workload.outputScale ?? current.outputScale,
  };
  const stay = priceHorizon(current, reference);
  const move = priceHorizon(
    shared ? { ...proposed, reuse: current.reuse } : proposed,
    reference,
  );
  if (!stay || !move) return undefined;
  // Ranking uses upper costs. Payback must beat even the cheaper stay
  // scenario, which repeats the same request when cache behavior is unknown.
  const firstDeltaUsd = move.firstUsd - (stay.lowerRequestUsd ?? stay.firstUsd);
  const laterDeltaUsd = move.laterUsd - (stay.lowerRequestUsd ?? stay.laterUsd);
  const horizonDeltaUsd = move.upperUsd - stay.lowerUsd;
  const returnPenaltyUsd =
    shared || returnRule === 'off'
      ? undefined
      : returnPenalty(current, workload, stay);
  const adjustedDeltaUsd =
    returnPenaltyUsd === undefined
      ? undefined
      : horizonDeltaUsd + returnPenaltyUsd;
  const appliedSwitchUsd =
    move.upperUsd + (returnRule === 'apply' ? (returnPenaltyUsd ?? 0) : 0);
  if (
    !isCost(appliedSwitchUsd) ||
    (adjustedDeltaUsd !== undefined && !Number.isFinite(adjustedDeltaUsd))
  )
    return undefined;
  return {
    stay,
    move,
    firstDeltaUsd,
    laterDeltaUsd,
    horizonDeltaUsd,
    paybackRequests: paybackRequests(firstDeltaUsd, laterDeltaUsd),
    returnPenaltyUsd,
    adjustedDeltaUsd,
    appliedSwitchUsd,
  };
};

/** The current reuse projection must use one request away. A cold or
 * unobserved return is not proof of a zero incremental cost. */
export const priceShortSwitchDelta = (
  current: PriceCandidate,
  proposed: PriceCandidate,
  workload: Workload,
): number | undefined => {
  const comparison = priceSwitch(current, proposed, {
    ...workload,
    horizonRequests: 1,
  });
  if (!comparison) return undefined;
  return cacheScope(current) === cacheScope(proposed) ||
    comparison.stay.mode === 'disabled'
    ? comparison.firstDeltaUsd
    : comparison.adjustedDeltaUsd;
};
