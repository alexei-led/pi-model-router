import { ROUTER_ACTIVITIES, ROUTER_TIERS, type RoutingEngine } from '../types';
import {
  type AutoRestriction,
  activityPool,
  adequate,
  autoRestriction,
  type EngineCandidate,
  preferEffort,
  rankCandidates,
  sameFitPriority,
  tierDemand,
  validScore,
} from './candidates';
import {
  type Ballot,
  decisiveUpgrade,
  type EngineAdvice,
  gateMovement,
  hasPayback,
  type MovementContext,
  type MovementHold,
} from './movement';

export interface EngineVotes {
  scope: string;
  sequence: number;
  table?: Ballot | undefined;
  auto?: Ballot | undefined;
}

export interface EngineInput extends MovementContext {
  engine?: RoutingEngine | undefined;
  /** D1 result after the existing Table selector and mandatory safeguards. */
  tableId: string;
  candidates: readonly EngineCandidate[];
  /** Stay-only attempt for a validated incumbent or a direct Table continuation. */
  fallbackIncumbent?: EngineCandidate | undefined;
  incumbentId?: string | undefined;
  /** Pricing only. Does not authorize task continuity, dwell, or votes. */
  intercomCache?: { referenceId: string; limitUsd: number } | undefined;
  coldCreditCapUsd?: number | undefined;
  continuing: boolean;
  /** Opaque owner + branch + task + effective policy (including mode and engine). */
  scope: string;
  votes?: EngineVotes | undefined;
  advice?: EngineAdvice | undefined;
  bypass?:
    | 'pin'
    | 'budget'
    | 'invalid-continuation'
    | 'control'
    | 'recovery'
    | 'native'
    | 'reuse'
    | 'no-advice'
    | undefined;
}

export interface EngineChoice {
  proposedId?: string;
  /** Missing means stop: never delegate the rejected proposal or an arbitrary cell. */
  servedId?: string;
  reason:
    | AutoRestriction
    | 'invalid-matrix'
    | 'table'
    | 'ranked'
    | 'unrated-table'
    | 'unrated-incumbent'
    | 'activity'
    | 'intercom-cost'
    | 'stale'
    | 'bypass'
    | MovementHold;
}

export interface EngineDecision extends EngineChoice {
  engine: RoutingEngine;
  shadow?: EngineChoice;
  votes?: EngineVotes;
  demand?: number;
}

/** All references for display and identity lookup, not the ranking pool. */
export const engineRoutes = ({
  candidates,
  fallbackIncumbent,
}: Pick<
  EngineInput,
  'candidates' | 'fallbackIncumbent'
>): readonly EngineCandidate[] =>
  fallbackIncumbent ? [...candidates, fallbackIncumbent] : candidates;

export const validEngineMatrix = (
  input: Omit<EngineInput, 'scope' | 'votes'> & {
    votes?: Omit<EngineVotes, 'scope'> | undefined;
  },
): boolean => {
  const {
    candidates,
    fallbackIncumbent: fallback,
    incumbentId,
    intercomCache,
  } = input;
  if (candidates.length > ROUTER_TIERS.length * (ROUTER_ACTIVITIES.length + 1))
    return false;
  const ids = new Set<string>();
  const cells = new Set<string>();
  const resolved = candidates[0]?.activityEligible !== undefined;
  const destinations = new Set<string>();
  for (const { id, primaryId, tier, cell, activityEligible } of candidates) {
    const key = `${tier}:${cell ?? ''}`;
    if (!id || !primaryId || ids.has(id) || cells.has(key)) return false;
    if ((activityEligible !== undefined) !== resolved) return false;
    if (activityEligible) {
      if (destinations.has(tier)) return false;
      destinations.add(tier);
    }
    ids.add(id);
    cells.add(key);
  }
  if (
    intercomCache &&
    (!Number.isFinite(intercomCache.limitUsd) ||
      intercomCache.limitUsd < 0 ||
      !(
        ids.has(intercomCache.referenceId) ||
        fallback?.id === intercomCache.referenceId
      ))
  )
    return false;
  if (!fallback) return true;
  const source = candidates.find(
    (c) => c.tier === fallback.tier && c.cell === fallback.cell,
  );
  return (
    !!source &&
    !!fallback.id &&
    (input.continuing
      ? fallback.id === incumbentId
      : (fallback.id === input.tableId ||
          fallback.id === intercomCache?.referenceId) &&
        incumbentId === undefined &&
        input.votes === undefined &&
        input.dwellRequests === 0) &&
    !ids.has(fallback.id) &&
    !!fallback.primaryId &&
    fallback.primaryId !== source.primaryId &&
    fallback.activityEligible === source.activityEligible
  );
};

interface Proposal {
  choice: EngineChoice;
  ballot?: Ballot | undefined;
}

const select = (
  input: EngineInput,
  table: EngineCandidate,
  auto: boolean,
  stale: boolean,
  prior: Ballot | undefined,
): Proposal => {
  const { mode, coldCreditCapUsd, bypass, advice, incumbentId } = input;
  const restriction = (c: EngineCandidate) =>
    auto
      ? autoRestriction(c, mode, bypass === 'recovery', coldCreditCapUsd)
      : c.quotaHeld
        ? 'quota-held'
        : undefined;
  const allowed = engineRoutes(input).filter((c) => !restriction(c));
  const fresh = !stale && !bypass && advice;
  const pool = fresh && auto ? activityPool(allowed, fresh.activity) : allowed;
  const incumbent = input.continuing
    ? pool.find((c) => c.id === incumbentId)
    : undefined;
  const permittedTable = pool.find((c) => c.id === table.id);
  const rejected = (): Proposal => ({
    choice: { proposedId: table.id, reason: restriction(table) ?? 'activity' },
  });
  if (!fresh) {
    const selected =
      stale && (auto || input.policy?.stability) && incumbent
        ? incumbent
        : permittedTable;
    if (!selected) return rejected();
    const keep =
      (stale || bypass === 'reuse' || !bypass) &&
      incumbent &&
      prior?.incumbentId === incumbent.id &&
      pool.some((c) => c.id === prior.targetId);
    return {
      choice: {
        proposedId: selected.id,
        servedId: selected.id,
        reason: stale ? 'stale' : 'bypass',
      },
      ballot: keep ? prior : undefined,
    };
  }
  const candidates = pool.filter((c) => c !== input.fallbackIncumbent);
  const demand = tierDemand(fresh.tier);
  const ranked = auto
    ? rankCandidates(candidates, mode, demand, incumbent?.id)
    : undefined;
  let target = ranked ?? permittedTable ?? (auto ? incumbent : undefined);
  if (!target) return rejected();
  const tierEvidence = [fresh.topChoiceConfidence, fresh.routeProbability].some(
    (mass) => mass !== undefined && mass > 0 && mass <= 1,
  );
  if (
    ranked &&
    tierEvidence &&
    (!incumbent ||
      !decisiveUpgrade(
        incumbent,
        ranked,
        fresh,
        input.policy?.strongAdviceConfidence ?? 0.9,
      ))
  ) {
    target = preferEffort(candidates, ranked, incumbent, mode, demand);
  }
  if (
    auto &&
    incumbent &&
    target.primaryId !== incumbent.primaryId &&
    (!validScore(target.score) ||
      (!validScore(incumbent.score) &&
        (tierDemand(target.tier) <= tierDemand(incumbent.tier) ||
          !adequate(target, demand))))
  ) {
    return {
      choice: {
        proposedId: target.id,
        servedId: incumbent.id,
        reason: 'unrated-incumbent',
      },
    };
  }
  const reason = !auto
    ? 'table'
    : ranked
      ? 'ranked'
      : permittedTable
        ? 'unrated-table'
        : 'unrated-incumbent';
  let gate =
    incumbent && (input.policy?.stability ?? auto)
      ? gateMovement(input, incumbent, target, fresh, prior, auto)
      : undefined;
  if (
    incumbent &&
    validScore(incumbent.score) &&
    gate?.shortPayback === false
  ) {
    const blocked = target;
    const alternatives = candidates.filter((candidate) => {
      if (
        candidate.primaryId === incumbent.primaryId ||
        !hasPayback(candidate.shortDeltaUsd) ||
        !sameFitPriority(candidate, blocked, mode, demand)
      )
        return false;
      const move = gateMovement(
        input,
        incumbent,
        candidate,
        fresh,
        prior,
        auto,
      );
      return move.shortPayback === true || !move.hold;
    });
    const alternative = rankCandidates(
      alternatives,
      mode,
      demand,
      incumbent.id,
    );
    if (alternative) {
      target = alternative;
      // Reuse only a prior ballot that already names this actual target.
      gate = gateMovement(input, incumbent, alternative, fresh, prior, auto);
    }
  }
  return {
    choice: {
      proposedId: target.id,
      servedId: gate?.hold && incumbent ? incumbent.id : target.id,
      reason: gate?.hold ?? reason,
    },
    ballot: gate?.ballot,
  };
};

const intercomChoice = (
  input: EngineInput,
  choice: EngineChoice,
  auto: boolean,
): EngineChoice => {
  const gate = input.intercomCache;
  if (!gate || (input.bypass && input.bypass !== 'no-advice')) return choice;
  const routes = engineRoutes(input);
  const current = routes.find((candidate) => candidate.id === gate.referenceId);
  const next = routes.find((candidate) => candidate.id === choice.servedId);
  if (
    !current?.warm ||
    !current.modelId ||
    !next?.modelId ||
    next.modelId === current.modelId ||
    current.quotaHeld ||
    (auto &&
      autoRestriction(current, input.mode, false, input.coldCreditCapUsd)) ||
    next.intercomInputUsd === undefined ||
    !(next.intercomInputUsd > gate.limitUsd) ||
    (next.intercomConfidence ?? -1) >=
      (input.policy?.strongAdviceConfidence ?? 0.9)
  )
    return choice;
  return { ...choice, servedId: current.id, reason: 'intercom-cost' };
};

/** Commit returned votes only for a current successful terminal result. Discard
 * them on a different actual attempt; neither proposals nor Shadow are outcomes. */
export const selectEngineRoute = (input: EngineInput): EngineDecision => {
  const { engine = 'table', scope, advice, bypass } = input;
  if (!validEngineMatrix(input)) return { engine, reason: 'invalid-matrix' };
  const table = engineRoutes(input).find((c) => c.id === input.tableId);
  if (!table) return { engine, reason: 'invalid-matrix' };
  const prior =
    input.continuing && input.votes?.scope === scope ? input.votes : undefined;
  const stale =
    !bypass &&
    advice !== undefined &&
    (!Number.isSafeInteger(advice.sequence) ||
      advice.sequence < 0 ||
      (prior !== undefined && advice.sequence <= prior.sequence));
  const live = select(
    input,
    table,
    engine === 'auto',
    stale,
    engine === 'auto' ? prior?.auto : prior?.table,
  );
  const shadow =
    engine === 'shadow'
      ? select(input, table, true, stale, prior?.auto)
      : undefined;
  const choice = intercomChoice(input, live.choice, engine === 'auto');
  const fresh = !bypass && !stale ? advice : undefined;
  const sequence = fresh?.sequence ?? prior?.sequence;
  const stayed = choice.servedId === input.incumbentId;
  const tableBallot = engine === 'auto' ? undefined : live.ballot;
  const autoBallot = engine === 'auto' ? live.ballot : shadow?.ballot;
  return {
    engine,
    ...choice,
    ...(shadow ? { shadow: intercomChoice(input, shadow.choice, true) } : {}),
    ...(fresh ? { demand: tierDemand(fresh.tier) } : {}),
    ...(sequence !== undefined && live.choice.servedId
      ? {
          votes: {
            scope,
            sequence,
            ...(stayed && tableBallot ? { table: tableBallot } : {}),
            ...(stayed && autoBallot ? { auto: autoBallot } : {}),
          },
        }
      : {}),
  };
};
