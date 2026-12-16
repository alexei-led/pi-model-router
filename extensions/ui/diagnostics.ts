import {
  type CapabilityRating,
  capabilityCoverage,
} from '../evidence/capability';
import { aggregateDecisions, type DecisionStats } from '../observability/stats';
import { describeHold } from '../provider-failover';
import type {
  RouterRuntimeView,
  RouterUIRuntimeState,
  RoutingDecision,
} from '../types';
import { clock, count, latency, percent, tierMeter, usdFine } from './format';

/** Detached, display-only snapshot. The engine is local to the last request, not restored history. */
export const runtimeView = (
  state: Pick<
    RouterUIRuntimeState,
    | 'currentConfig'
    | 'selectedProfile'
    | 'engineOverride'
    | 'queuedEffort'
    | 'lastDecision'
    | 'debugHistory'
    | 'decisionStats'
    | 'activeHolds'
    | 'replaySize'
  >,
): RouterRuntimeView => {
  const profile = state.selectedProfile;
  const configured = profile
    ? state.currentConfig.profiles[profile]?.engine
    : undefined;
  return {
    engine: state.engineOverride ?? configured ?? 'table',
    engineSource: state.engineOverride
      ? 'session'
      : configured
        ? 'profile'
        : 'default',
    queuedEffort: state.queuedEffort,
    lastEngine:
      state.lastDecision?.profile === profile
        ? structuredClone(state.lastDecision?.engine)
        : undefined,
    decisionStats:
      state.decisionStats ?? aggregateDecisions(state.debugHistory),
    activeHolds: (state.activeHolds ?? []).map((hold) => ({
      ...hold,
      scope: hold.scope === 'Shared quota' ? 'Shared quota' : 'Model',
    })),
    replaySize: state.replaySize ?? 0,
  };
};

export const engineLine = (view: RouterRuntimeView) =>
  `Engine: ${view.engine} (${view.engineSource})`;

const total = ({ usd, known, unknown }: DecisionStats['cache']['loss']) =>
  `${usdFine(usd)} (${known} known, ${unknown} unknown)`;
const ratingLine = (rating: CapabilityRating | undefined) => {
  if (!rating) return 'unrated';
  const label = `${rating.score}/3 · ${rating.origin} · ${rating.matched}`;
  return rating.origin === 'declaration'
    ? label
    : `${label} · ${rating.source} ${rating.date} · ${percent(rating.confidence)} confidence`;
};

export const diagnosticLines = (
  topic: 'decisions' | 'candidates' | 'cache' | 'holds' | 'evidence',
  view: RouterRuntimeView,
  history: readonly RoutingDecision[],
): string[] => {
  const { decisionStats: stats, lastEngine: engine } = view;
  if (topic === 'holds')
    return view.activeHolds.length
      ? view.activeHolds.map(
          (hold) => `${hold.scope} · ${hold.kind} · ${describeHold(hold)}`,
        )
      : ['No active provider holds.'];
  if (topic === 'decisions')
    return [
      `Retained on this branch: ${count(stats.decisions, 'decision')} · ${count(stats.reviews, 'review')} · ${stats.switches.held} moves held · ${count(view.replaySize, 'replay capture')}`,
      ...history.toReversed().map((decision) => {
        const prefix = `[${clock(decision.timestamp)}] ${decision.profile}`;
        if (decision.reviewOnly)
          return `${prefix} · review only · ${decision.classification?.outcome ?? 'unknown'}`;
        const observation = decision.observation;
        const proposal = decision.proposedRoute;
        return [
          prefix,
          observation
            ? `${observation.engine} · ${observation.bypass ?? observation.reason} · selected ${observation.selectedTier}`
            : decision.reasonCode,
          proposal && `proposed ${proposal.model} · ${proposal.thinking}`,
          `${decision.generation ? 'delegated' : 'route'} ${decision.targetLabel} · ${decision.thinking}`,
          decision.isGenerationFailed && 'failed',
          decision.generation?.modelMismatch && 'model mismatch',
          observation?.shadowReason &&
            `shadow ${observation.shadowTier ?? 'unavailable'} · ${observation.shadowReason}`,
        ]
          .filter(Boolean)
          .join(' · ');
      }),
      ...(history.length
        ? []
        : ['No retained decisions. Use /router log on to collect.']),
    ];
  const { cache } = stats;
  const lines =
    topic === 'cache'
      ? [
          `Retained branch: ${count(cache.samples, 'sample')} · ${cache.readTokens}/${cache.promptTokens} prompt tokens read (${cache.readShare === undefined ? 'unknown' : percent(cache.readShare)}) · ${cache.writeTokens} written`,
          `Estimated loss ${total(cache.loss)} · write premium vs reads ${total(cache.writePremium)} (may overlap)`,
          ...cache.byCause.map(
            (row) => `${row.cause}: ${row.tokens} tokens · ${total(row)}`,
          ),
        ]
      : [];
  if (!engine)
    return [...lines, 'No current request snapshot for this profile.'];
  const { input, result, routes } = engine;
  lines.push(
    `Last request · ${result.engine} · ${input.mode} · ${input.bypass ?? result.reason}`,
  );
  if (topic === 'evidence') {
    const counts = capabilityCoverage(routes.map((route) => route.rating));
    lines.push(
      `Declarations ${counts.declaration} · private ${counts.private} · bundled ${counts.bundled} · unknown ${counts.unknown}`,
    );
  }
  if (topic === 'candidates') {
    lines.push(
      `Matrix cells · ${input.policy?.horizonRequests ?? 'unknown'}-request catalog upper bounds, not bills`,
    );
    if (result.shadow)
      lines.push(`Shadow after gates: ${result.shadow.reason}`);
  }
  // Keep the selected and proposed cells visible even in a short terminal summary.
  const highlighted = new Set([
    result.servedId,
    result.proposedId,
    result.shadow?.servedId,
    result.shadow?.proposedId,
  ]);
  const ordered = routes.toSorted(
    (a, b) => Number(highlighted.has(b.id)) - Number(highlighted.has(a.id)),
  );
  for (const { id, pair, rating, cache: estimate } of ordered) {
    const candidate = input.candidates.find((entry) => entry.id === id);
    const label = `${tierMeter(pair.tier)} ${pair.tier}/${candidate?.cell ?? 'generic'} · ${pair.model} · ${pair.thinking}`;
    if (topic === 'evidence') lines.push(`${label} · ${ratingLine(rating)}`);
    else if (topic === 'cache')
      lines.push(
        estimate
          ? `${label} · ${estimate.condition} · ${count(estimate.samples, 'sample')} · age ${estimate.ageMs === undefined ? 'unknown' : latency(estimate.ageMs)} · intervening requests ${estimate.awayRequests ?? 'unknown'}`
          : `${label} · unknown`,
      );
    else
      lines.push(
        [
          label,
          candidate?.billing ?? 'unknown',
          usdFine(candidate?.horizonUpperUsd),
          id === input.tableId && 'table',
          id === result.proposedId && 'proposed',
          id === result.servedId && 'selected',
          id === result.shadow?.proposedId && 'shadow proposed',
          id === result.shadow?.servedId && 'shadow selected',
        ]
          .filter(Boolean)
          .join(' · '),
      );
  }
  return lines;
};
