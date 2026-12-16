import type {
  RouterActivity,
  RouterMode,
  RouterSwitchPolicy,
  RouterTier,
} from '../types';
import { type EngineCandidate, tierDemand, validScore } from './candidates';

/** One fresh, authorized classifier operation. Never synthesize this on reuse. */
export interface EngineAdvice {
  sequence: number;
  tier: RouterTier;
  activity?: RouterActivity | undefined;
  /** Only accepted top-choice evidence for this tier, never CDF or activity alone. */
  topChoiceConfidence?: number | undefined;
  routeProbability?: number | undefined;
  /** Affirmative semantic evidence from this operation, not an earlier phase. */
  semanticProgress?: boolean | undefined;
}

export interface MovementContext {
  mode: RouterMode;
  policy?: Partial<RouterSwitchPolicy> | undefined;
  /** Completed successful requests on the incumbent, not review count. */
  dwellRequests: number;
}

export interface Ballot {
  incumbentId: string;
  targetId: string;
  direction: 'up' | 'down';
  count: number;
}

export type MovementHold = 'votes' | 'dwell' | 'progress' | 'mass' | 'payback';

interface Movement {
  hold?: MovementHold;
  ballot?: Ballot;
}

export const movementDefaults = {
  cost: { up: 2, down: 1, mass: 0.65, dwell: 4 },
  balanced: { up: 2, down: 2, mass: 0.9, dwell: 8 },
  quality: { up: 1, down: 3, mass: 0.95, dwell: 16 },
} as const;

const decisiveUpgrade = (
  incumbent: EngineCandidate,
  target: EngineCandidate,
  advice: EngineAdvice,
  strong: number,
): boolean => {
  const { topChoiceConfidence: confidence, tier } = advice;
  if (confidence === undefined || !(confidence > 0 && confidence <= 1))
    return false;
  const jump = tierDemand(tier) - tierDemand(incumbent.tier);
  return (
    jump > 0 &&
    (confidence >= strong ||
      (jump >= 2 && tierDemand(target.tier) - tierDemand(incumbent.tier) >= 2))
  );
};

/** Neither repricing nor a repeated tool request can manufacture a vote. */
export const gateMovement = (
  { mode, policy, dwellRequests }: MovementContext,
  incumbent: EngineCandidate,
  target: EngineCandidate,
  advice: EngineAdvice,
  prior: Ballot | undefined,
): Movement => {
  if (incumbent.primaryId === target.primaryId) return {};
  const change =
    validScore(target.score) && validScore(incumbent.score)
      ? target.score - incumbent.score
      : tierDemand(target.tier) - tierDemand(incumbent.tier);
  const settings = movementDefaults[mode];
  const dwellMet =
    dwellRequests >= (policy?.minDwellRequests ?? settings.dwell);
  const delta = target.horizonDeltaUsd;
  const paysBack = delta !== undefined && Number.isFinite(delta) && delta < 0;
  if (change === 0) {
    if (!dwellMet) return { hold: 'dwell' };
    return paysBack ? {} : { hold: 'payback' };
  }
  if (
    change > 0 &&
    decisiveUpgrade(
      incumbent,
      target,
      advice,
      policy?.strongAdviceConfidence ?? 0.9,
    )
  )
    return {};
  if (change < 0) {
    if (!advice.semanticProgress) return { hold: 'progress' };
    const mass = advice.routeProbability;
    if (
      mass === undefined ||
      !(mass >= (policy?.downgradeMass ?? settings.mass) && mass <= 1)
    )
      return { hold: 'mass' };
  }
  const direction = change > 0 ? 'up' : 'down';
  const required =
    change > 0
      ? (policy?.upgradeVotes ?? settings.up)
      : (policy?.downgradeVotes ?? settings.down);
  const repeated =
    prior?.incumbentId === incumbent.id &&
    prior.targetId === target.id &&
    prior.direction === direction;
  const ballot: Ballot = {
    incumbentId: incumbent.id,
    targetId: target.id,
    direction,
    count: Math.min(required, repeated ? prior.count + 1 : 1),
  };
  if (ballot.count < required) return { hold: 'votes', ballot };
  if (change < 0 && !dwellMet) return { hold: 'dwell', ballot };
  if (change < 0 && !paysBack) return { hold: 'payback', ballot };
  return { ballot };
};
