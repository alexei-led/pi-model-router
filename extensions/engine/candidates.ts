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
      headroom:
        mode === 'quality' && demand >= 2 ? Math.min(score, demand + 0.5) : 0,
      plan:
        candidate.billing === 'plan' &&
        (mode === 'cost' || priceKnown(horizonUpperUsd)),
      price: priceKnown(horizonUpperUsd)
        ? horizonUpperUsd
        : Number.POSITIVE_INFINITY,
      incumbent: candidate.id === incumbentId,
    };
    if (!best || compare(rank, best) < 0) best = rank;
  }
  return best?.candidate;
};
