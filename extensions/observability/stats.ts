import { MAX_DEBUG_HISTORY } from '../constants';
import { isRouterActivity } from '../domain';
import type { Billing, ClassifierDiagnostics, RoutingDecision } from '../types';
import {
  type DecisionObservation,
  decisionObservation,
  isAmount,
  isBilling,
  isClassifierRequestId,
  isTokenCount,
} from './records';

interface Row {
  decision: RoutingDecision;
  observation: DecisionObservation | undefined;
}

const totals = (amounts: readonly (number | undefined)[]) => {
  const known = amounts.filter(isAmount);
  return {
    known: known.length,
    unknown: amounts.length - known.length,
    usd: known.length
      ? known.reduce((sum, amount) => sum + amount, 0)
      : undefined,
  };
};

const grouped = <Key extends string>(
  rows: readonly Row[],
  keyFor: (row: Row) => Key,
) => {
  const groups = new Map<Key, Row[]>();
  for (const row of rows) {
    const key = keyFor(row);
    const entries = groups.get(key) ?? [];
    entries.push(row);
    groups.set(key, entries);
  }
  return groups;
};

const cost = ({ decision }: Row) => decision.generation?.reportedCostUsd;
const byCost = <Key extends string>(
  rows: readonly Row[],
  key: (row: Row) => Key,
) =>
  Array.from(grouped(rows, key), ([key, group]) => ({
    key,
    ...totals(group.map(cost)),
  }));

// Pi totals span attempts. Do not assign the whole chain to its final model.
const attributable = ({ decision: { generation } }: Row) =>
  generation?.attempts === 1 && !generation.modelMismatch;
const billing = (row: Row): Billing => {
  if (!attributable(row)) return 'unknown';
  const actual = row.decision.generation?.billing;
  if (isBilling(actual)) return actual;
  return row.observation?.selectionMatched
    ? (row.observation.selectedBilling ?? 'unknown')
    : 'unknown';
};

const classifierStats = (history: readonly RoutingDecision[]) => {
  const operations = new Map<string, ClassifierDiagnostics>();
  let duplicates = 0;
  let withoutId = 0;
  for (const { classification } of history) {
    if (!classification) continue;
    const { requestId } = classification;
    if (!isClassifierRequestId(requestId)) withoutId++;
    else if (operations.has(requestId)) duplicates++;
    else operations.set(requestId, classification);
  }
  const calls = [...operations.values()];
  const completed = calls.filter((call) => call.outcome !== 'cancelled');
  const latency = completed
    .map((call) => call.latencyMs)
    .filter(isAmount)
    .sort((a, b) => a - b);
  const n = latency.length;
  const lower = latency[Math.floor((n - 1) / 2)];
  const upper = latency[Math.floor(n / 2)];
  return {
    operations: calls.length,
    duplicates,
    withoutId,
    nonCancelled: completed.length,
    selected: completed.filter((call) => call.outcome === 'selected').length,
    uncertain: completed.filter((call) => call.outcome === 'uncertain').length,
    timeouts: completed.filter((call) => call.outcome === 'deadline').length,
    latencySamples: n,
    p50Ms:
      lower !== undefined && upper !== undefined
        ? (lower + upper) / 2
        : undefined,
    p95Ms: latency[Math.ceil(0.95 * n) - 1],
    cost: totals(calls.map((call) => call.costUsd)),
  };
};

const cacheStats = (rows: readonly Row[]) => {
  let samples = 0;
  let promptTokens = 0;
  let readTokens = 0;
  let writeTokens = 0;
  for (const {
    decision: { generation },
  } of rows) {
    if (!generation) continue;
    const { inputTokens, cacheReadTokens, cacheWriteTokens } = generation;
    if (![inputTokens, cacheReadTokens, cacheWriteTokens].every(isTokenCount))
      continue;
    const prompt = inputTokens + cacheReadTokens + cacheWriteTokens;
    if (!Number.isSafeInteger(prompt + promptTokens)) continue;
    samples++;
    promptTokens += prompt;
    readTokens += cacheReadTokens;
    writeTokens += cacheWriteTokens;
  }
  const losses = rows.filter(
    ({ observation }) => observation?.lossCause !== undefined,
  );
  const lossCost = ({ observation }: Row) => observation?.lossUsd;
  return {
    samples,
    promptTokens,
    readTokens,
    writeTokens,
    readShare: promptTokens ? readTokens / promptTokens : undefined,
    // Both compare to hits. They can overlap and must not be added together.
    writePremium: totals(
      rows.map(({ observation }) => observation?.writePremiumUsd),
    ),
    loss: totals(rows.map(lossCost)),
    byCause: Array.from(
      grouped(losses, ({ observation }) => observation?.lossCause ?? 'unknown'),
      ([cause, group]) => ({
        cause,
        tokens: group.reduce(
          (sum, { observation }) => sum + (observation?.lossTokens ?? 0),
          0,
        ),
        ...totals(group.map(lossCost)),
      }),
    ),
  };
};

const movementHeld = (reason: DecisionObservation['shadowReason']) =>
  reason === 'votes' ||
  reason === 'dwell' ||
  reason === 'mass' ||
  reason === 'progress' ||
  reason === 'intercom-cost' ||
  reason === 'payback';

const comparable = ({ decision }: Row) =>
  !!decision.generation &&
  !decision.generation.modelMismatch &&
  !decision.isGenerationFailed;

const shadowStats = (rows: readonly Row[]) => {
  const result = {
    decisions: 0,
    bypassed: 0,
    unrated: 0,
    unavailable: 0,
    compared: 0,
    agreed: 0,
    held: 0,
  };
  for (const row of rows) {
    const observation = row.observation;
    if (observation?.engine !== 'shadow') continue;
    result.decisions++;
    const { reason, shadowReason, shadowAgrees, selectionMatched } =
      observation;
    if (reason === 'bypass' || reason === 'stale') result.bypassed++;
    else if (
      shadowReason === 'unrated-table' ||
      shadowReason === 'unrated-incumbent'
    )
      result.unrated++;
    else if (
      !selectionMatched ||
      !comparable(row) ||
      shadowAgrees === undefined ||
      (shadowReason !== 'ranked' && !movementHeld(shadowReason))
    )
      result.unavailable++;
    else {
      result.compared++;
      if (shadowAgrees) result.agreed++;
      if (movementHeld(shadowReason)) result.held++;
    }
  }
  return result;
};

const pinned = ({ decision, observation }: Row) =>
  decision.reasonCode === 'pinned' || observation?.bypass === 'pin';
const controlled = ({ decision }: Row) =>
  decision.promptControl?.outcome === 'applied';
const effortOverride = ({ decision }: Row) =>
  decision.generation?.effortOverride === true;
const manual = (row: Row) =>
  pinned(row) || controlled(row) || effortOverride(row);
const escalated = ({ decision }: Row) =>
  decision.reasonCode === 'escalation' ||
  decision.reasonCode === 'cost-recovery' ||
  decision.escalatedFrom !== undefined ||
  decision.costRecovery === true;

// One-step, retained model transitions only. No price inference from tier, mode
// or measured costs of different workloads. Reviews never consume the next step.
const cheaperStats = (rows: readonly Row[]) => {
  const result = {
    pricedSwitches: 0,
    cheaper: 0,
    followed: 0,
    reversed: 0,
    manualReturns: 0,
    escalated: 0,
  };
  for (const [index, row] of rows.entries()) {
    const { decision, observation } = row;
    const previous = decision.generation?.shadow?.previousModel;
    if (
      decision.generation?.transition !== 'model-switch' ||
      !previous ||
      observation?.horizonDeltaUsd === undefined
    )
      continue;
    result.pricedSwitches++;
    if (observation.horizonDeltaUsd >= 0) continue;
    result.cheaper++;
    const next = rows[index + 1];
    if (
      !next ||
      next.decision.profile !== decision.profile ||
      !comparable(next)
    )
      continue;
    const generation = next.decision.generation;
    if (
      generation?.transition === 'same-model'
        ? next.decision.targetLabel !== decision.targetLabel
        : generation?.shadow?.previousModel !== decision.targetLabel
    )
      continue;
    result.followed++;
    if (escalated(next)) result.escalated++;
    if (next.decision.targetLabel === previous) {
      result.reversed++;
      if (manual(next)) result.manualReturns++;
    }
  }
  return result;
};

/** Oldest first, active branch only. Counts are retained observations, not tasks. */
export const aggregateDecisions = (history: readonly RoutingDecision[]) => {
  const retained = history.slice(-MAX_DEBUG_HISTORY);
  const rows = retained
    .filter((decision) => !decision.reviewOnly)
    .map((decision) => ({
      decision,
      observation: decisionObservation(decision, decision.generation),
    }));
  const transitions = rows.filter(
    (row) =>
      comparable(row) && row.decision.generation?.transition !== 'initial',
  );
  const holds = rows.filter(
    ({ decision, observation }) =>
      movementHeld(observation?.reason) ||
      decision.switchCost?.reason === 'cost-held',
  );
  const quota = rows.filter(
    ({ decision }) => typeof decision.generation?.quotaHeld === 'boolean',
  );
  return {
    decisions: rows.length,
    reviews: retained.length - rows.length,
    generation: {
      cost: totals(rows.map(cost)),
      byBilling: byCost(rows, billing),
      byModel: byCost(rows, (row) =>
        attributable(row) ? row.decision.targetLabel : 'unknown',
      ),
      byActivity: byCost(rows, ({ decision }) =>
        isRouterActivity(decision.activity) ? decision.activity : 'unknown',
      ),
      failed: rows.filter(({ decision }) => decision.isGenerationFailed).length,
      mismatches: rows.filter(
        ({ decision }) => decision.generation?.modelMismatch,
      ).length,
      multipleAttempts: rows.filter(
        ({ decision }) => (decision.generation?.attempts ?? 0) > 1,
      ).length,
    },
    cache: cacheStats(rows),
    switches: {
      transitions: transitions.length,
      modelSwitches: transitions.filter(
        ({ decision }) => decision.generation?.transition === 'model-switch',
      ).length,
      held: holds.length,
    },
    quota: {
      observed: quota.length,
      held: quota.filter(({ decision }) => decision.generation?.quotaHeld)
        .length,
    },
    overrides: {
      manual: rows.filter(manual).length,
      pinned: rows.filter(pinned).length,
      prompt: rows.filter(controlled).length,
      effort: rows.filter(effortOverride).length,
      effortObserved: rows.filter(
        ({ decision }) =>
          typeof decision.generation?.effortOverride === 'boolean',
      ).length,
    },
    cheaper: cheaperStats(rows),
    shadow: shadowStats(rows),
    classifier: classifierStats(retained),
  };
};

export type DecisionStats = ReturnType<typeof aggregateDecisions>;
