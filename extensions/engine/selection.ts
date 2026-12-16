import { ROUTER_ACTIVITIES, ROUTER_TIERS, type RoutingEngine } from '../types';
import {
  type AutoRestriction,
  activityPool,
  autoRestriction,
  type EngineCandidate,
  rankCandidates,
  tierDemand,
} from './candidates';
import {
  type Ballot,
  type EngineAdvice,
  gateMovement,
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
  incumbentId?: string | undefined;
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

const validMatrix = (candidates: readonly EngineCandidate[]): boolean => {
  if (candidates.length > ROUTER_TIERS.length * (ROUTER_ACTIVITIES.length + 1))
    return false;
  const ids = new Set<string>();
  const cells = new Set<string>();
  for (const { id, primaryId, tier, cell } of candidates) {
    const key = `${tier}:${cell ?? ''}`;
    if (!id || !primaryId || ids.has(id) || cells.has(key)) return false;
    ids.add(id);
    cells.add(key);
  }
  return true;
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
  const allowed = input.candidates.filter((c) => !restriction(c));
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
  const ranked = auto
    ? rankCandidates(pool, mode, tierDemand(fresh.tier), incumbent?.id)
    : undefined;
  const target = ranked ?? permittedTable ?? (auto ? incumbent : undefined);
  if (!target) return rejected();
  const reason = !auto
    ? 'table'
    : ranked
      ? 'ranked'
      : permittedTable
        ? 'unrated-table'
        : 'unrated-incumbent';
  const gate =
    incumbent && (input.policy?.stability ?? auto)
      ? gateMovement(input, incumbent, target, fresh, prior)
      : undefined;
  return {
    choice: {
      proposedId: target.id,
      servedId: gate?.hold && incumbent ? incumbent.id : target.id,
      reason: gate?.hold ?? reason,
    },
    ballot: gate?.ballot,
  };
};

/** Commit returned votes only for a current successful terminal result. Discard
 * them on a different actual attempt; neither proposals nor Shadow are outcomes. */
export const selectEngineRoute = (input: EngineInput): EngineDecision => {
  const { engine = 'table', candidates, scope, advice, bypass } = input;
  if (!validMatrix(candidates)) return { engine, reason: 'invalid-matrix' };
  const table = candidates.find((c) => c.id === input.tableId);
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
  const fresh = !bypass && !stale ? advice : undefined;
  const sequence = fresh?.sequence ?? prior?.sequence;
  const stayed = live.choice.servedId === input.incumbentId;
  const tableBallot = engine === 'auto' ? undefined : live.ballot;
  const autoBallot = engine === 'auto' ? live.ballot : shadow?.ballot;
  return {
    engine,
    ...live.choice,
    ...(shadow ? { shadow: shadow.choice } : {}),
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
