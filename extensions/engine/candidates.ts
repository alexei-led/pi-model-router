import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { THINKING_LEVELS } from '../domain';
import {
  type Billing,
  type ModelDefinition,
  ROUTER_TIERS,
  type RouterActivity,
  type RouterMode,
  type RouterTier,
} from '../types';

/** Facts for a cell primary or the separately validated incumbent attempt. */
export interface EngineCandidate {
  id: string;
  /** Stable opaque identity of the physical primary + effective effort. */
  primaryId: string;
  /** Equality of exact live physical models, independent of effort. */
  modelId?: string | undefined;
  effort?: ThinkingLevel | undefined;
  tier: RouterTier;
  cell?: RouterActivity | undefined;
  /** Resolved cell membership when an ops engineering floor varies by tier. */
  activityEligible?: boolean | undefined;
  score?: number | undefined;
  billing?: Billing | undefined;
  autoUse?: ModelDefinition['autoUse'];
  quotaHeld?: boolean | undefined;
  warm?: boolean | undefined;
  coldFirstUsd?: number | undefined;
  horizonUpperUsd?: number | undefined;
  /** Comparable switch minus stay, including rebuilds, not two upper bounds. */
  horizonDeltaUsd?: number | undefined;
  /** One-request switch minus stay with a supported cache return cost. */
  shortDeltaUsd?: number | undefined;
  /** First-request input catalog scenario for an unmarked intercom turn. */
  intercomInputUsd?: number | undefined;
  /** Confidence in the tier/goal changes relevant to this cell, if asked. */
  intercomConfidence?: number | undefined;
}

export type AutoRestriction =
  | 'quota-held'
  | 'excluded'
  | 'recovery-only'
  | 'cold-credit-unknown'
  | 'cold-credit-cap';

const priceKnown = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0;

/** Also usable by the integrator to filter each attempt before D1 selection. */
export const autoRestriction = (
  candidate: Pick<
    EngineCandidate,
    'billing' | 'autoUse' | 'quotaHeld' | 'warm' | 'coldFirstUsd'
  >,
  mode: RouterMode,
  recovery: boolean,
  coldCreditCapUsd?: number,
): AutoRestriction | undefined => {
  if (candidate.quotaHeld) return 'quota-held';
  const use = candidate.autoUse?.[mode];
  if (use === 'excluded' || (use === 'recovery-only' && !recovery)) return use;
  if (
    candidate.billing === 'credits' &&
    !candidate.warm &&
    coldCreditCapUsd !== undefined
  ) {
    if (!priceKnown(candidate.coldFirstUsd)) return 'cold-credit-unknown';
    if (!(candidate.coldFirstUsd <= coldCreditCapUsd)) return 'cold-credit-cap';
  }
  return;
};

export const tierDemand = (tier: RouterTier): number =>
  ROUTER_TIERS.length - 1 - ROUTER_TIERS.indexOf(tier);

export const validScore = (score: number | undefined): score is number =>
  score !== undefined && score >= 0 && score <= 3;

/** Use the generic cell only where the accepted specialization is absent. */
export const activityPool = (
  candidates: readonly EngineCandidate[],
  activity: RouterActivity | undefined,
): EngineCandidate[] => {
  const specific = new Set(
    candidates.filter((c) => c.cell === activity).map((c) => c.tier),
  );
  return candidates.filter(
    (c) =>
      c.activityEligible ??
      (c.cell === activity || (!c.cell && !specific.has(c.tier))),
  );
};

export const adequate = (
  candidate: EngineCandidate,
  demand: number,
): candidate is EngineCandidate & { score: number } =>
  validScore(candidate.score) && candidate.score >= demand;

const preferredPlan = (candidate: EngineCandidate, mode: RouterMode): boolean =>
  candidate.billing === 'plan' &&
  (mode === 'cost' || priceKnown(candidate.horizonUpperUsd));

const headroom = (mode: RouterMode, demand: number, score: number): number =>
  mode === 'quality' && demand >= 2 ? Math.min(score, demand + 0.5) : 0;

/** Short economics can break a fit, not replace capability or payment priority. */
export const sameFitPriority = (
  candidate: EngineCandidate,
  target: EngineCandidate,
  mode: RouterMode,
  demand: number,
): boolean =>
  adequate(candidate, demand) &&
  adequate(target, demand) &&
  headroom(mode, demand, candidate.score) ===
    headroom(mode, demand, target.score) &&
  preferredPlan(candidate, mode) === preferredPlan(target, mode);

const effortIndex = (candidate: EngineCandidate): number =>
  candidate.effort === undefined
    ? -1
    : THINKING_LEVELS.indexOf(candidate.effort);

/** Compare the immutable primaries only, preserving billing preference. */
export const preferEffort = (
  candidates: readonly EngineCandidate[],
  ranked: EngineCandidate,
  incumbent: EngineCandidate | undefined,
  mode: RouterMode,
  demand: number,
): EngineCandidate => {
  if (mode === 'quality' || !adequate(ranked, demand)) return ranked;
  const reference = incumbent ?? ranked;
  const current = effortIndex(reference);
  if (!reference.modelId || current < 0 || !validScore(reference.score))
    return ranked;
  // Step up only if the current effort is insufficient.
  if (incumbent && adequate(incumbent, demand)) return ranked;
  let best: EngineCandidate | undefined;
  let lowest = incumbent ? THINKING_LEVELS.length : current;
  for (const candidate of candidates) {
    const effort = effortIndex(candidate);
    if (
      candidate.modelId !== reference.modelId ||
      effort < 0 ||
      effort >= lowest ||
      !adequate(candidate, demand) ||
      preferredPlan(candidate, mode) !== preferredPlan(ranked, mode)
    )
      continue;
    if (incumbent) {
      if (effort <= current) continue;
    } else {
      const price = candidate.horizonUpperUsd;
      const referencePrice = ranked.horizonUpperUsd;
      // Less effort is a fit adjustment, not authority to spend more or
      // to treat an unpriced candidate as cheaper.
      if (
        !priceKnown(price) ||
        !priceKnown(referencePrice) ||
        price > referencePrice
      )
        continue;
    }
    best = candidate;
    lowest = effort;
  }
  return best ?? ranked;
};

interface Rank {
  candidate: EngineCandidate;
  unmet: number;
  headroom: number;
  plan: boolean;
  price: number;
  incumbent: boolean;
}

const compare = (a: Rank, b: Rank): number =>
  a.unmet - b.unmet ||
  b.headroom - a.headroom ||
  Number(b.plan) - Number(a.plan) ||
  (a.price === b.price ? 0 : a.price - b.price) ||
  Number(b.incumbent) - Number(a.incumbent);

/** Input order breaks exact ties. Unrated candidates never compete as zeroes. */
export const rankCandidates = (
  candidates: readonly EngineCandidate[],
  mode: RouterMode,
  demand: number,
  incumbentId: string | undefined,
): EngineCandidate | undefined => {
  let best: Rank | undefined;
  for (const candidate of candidates) {
    const { score, horizonUpperUsd } = candidate;
    if (!validScore(score)) continue;
    const rank = {
      candidate,
      unmet: Math.max(0, demand - score),
      headroom: headroom(mode, demand, score),
      plan: preferredPlan(candidate, mode),
      price: priceKnown(horizonUpperUsd)
        ? horizonUpperUsd
        : Number.POSITIVE_INFINITY,
      incumbent: candidate.id === incumbentId,
    };
    if (!best || compare(rank, best) < 0) best = rank;
  }
  return best?.candidate;
};
