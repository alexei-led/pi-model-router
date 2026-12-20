import { MAX_DEBUG_HISTORY } from '../constants';
import { decisionObservation, isAmount } from '../observability/records';
import type { RoutingDecision } from '../types';
import { usdFine } from './format';

/** Explicit numeric allowlist: never render identities or free text from history. */
export const reportLines = (
  history: readonly RoutingDecision[],
  collecting: boolean,
): string[] => {
  const retained = history
    .slice(-MAX_DEBUG_HISTORY)
    .filter((row) => !row.reviewOnly);
  const replies = retained.filter(
    (row) => row.generation && !row.isGenerationFailed,
  );
  const estimates = replies.filter(
    (row) =>
      row.generation?.costSource === 'pi-usage-estimate' &&
      isAmount(row.generation.reportedCostUsd),
  );
  const other = replies.filter(
    (row) =>
      row.generation?.costSource !== 'pi-usage-estimate' &&
      isAmount(row.generation?.reportedCostUsd),
  );
  const sum = (rows: typeof replies) =>
    rows.length
      ? usdFine(
          rows.reduce(
            (total, row) => total + (row.generation?.reportedCostUsd ?? 0),
            0,
          ),
        )
      : 'unknown';
  let comparable = 0;
  let cheaper = 0;
  for (const row of replies) {
    const generation = row.generation;
    const observation = decisionObservation(row, generation);
    if (
      generation?.attempts !== 1 ||
      generation.modelMismatch ||
      generation.transition !== 'model-switch' ||
      !generation.shadow?.previousModel ||
      !observation?.selectionMatched ||
      observation.horizonDeltaUsd === undefined
    )
      continue;
    comparable++;
    if (observation.horizonDeltaUsd < 0) cheaper++;
  }
  return [
    `Retained branch only · collection ${collecting ? 'on' : 'off'} · ${retained.length} decisions · ${replies.length} successful recorded replies`,
    'History is bounded; /router log on collects. Log clear affects the retained view, not earlier session entries or transcripts. No clipboard or network action.',
    `Pi usage estimates, known subtotal: ${sum(estimates)} · ${estimates.length}/${replies.length} replies`,
    `Reported cost, source unspecified, known subtotal: ${sum(other)} · ${other.length}/${replies.length} replies`,
    `Unpriced: ${replies.length - estimates.length - other.length}/${replies.length} replies · unknown is not zero`,
    `Cheaper catalog moves: ${cheaper}/${comparable} comparable priced model switches`,
    'Successful recorded replies only; failed-only requests and advice excluded. Catalog estimates are not bills or savings.',
  ];
};
