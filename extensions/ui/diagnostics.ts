import type { SwitchEstimate } from '../economics/horizon';
import { activityPool, autoRestriction } from '../engine/candidates';
import { engineRoutes } from '../engine/selection';
import {
  type CapabilityRating,
  capabilityCoverage,
} from '../evidence/capability';
import { aggregateDecisions, type DecisionStats } from '../observability/stats';
import { describeHold } from '../provider-failover';
import type {
  RouterHold,
  RouterRuntimeView,
  RouterSwitchPolicy,
  RouterUIDiagnostic,
  RouterUIRuntimeState,
  RoutingDecision,
} from '../types';
import {
  clock,
  count,
  deltaUsd,
  hasModelMismatch,
  latency,
  mismatchedDelegation,
  percent,
  tierMeter,
  usdFine,
} from './format';

const holdScope = ({ scopeType, scope }: RouterHold): string => {
  if (scopeType === 'shared' || scope === 'Shared quota') return 'Shared quota';
  // Never infer a model from an untagged scope, even if it looks like a ref.
  return scopeType === 'model' && /^[^/\s\p{C}]+\/[^\s\p{C}]+$/u.test(scope)
    ? scope
    : 'Model';
};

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
      scope: holdScope(hold),
    })),
    replaySize: state.replaySize ?? 0,
  };
};

export const engineLine = (view: RouterRuntimeView) =>
  `Engine: ${view.engine} (${view.engineSource})`;

export const costTotal = ({
  usd,
  known,
  unknown,
}: DecisionStats['cache']['loss']) =>
  `${usdFine(usd)} (${known} known, ${unknown} unknown)`;
export const ratingLine = (rating: CapabilityRating | undefined) => {
  if (!rating) return 'unrated';
  const label = `${rating.score}/3 · ${rating.origin} · ${rating.matched}`;
  return rating.origin === 'declaration'
    ? `${label} · user-declared`
    : `${label} · ${rating.source} ${rating.date} · ${percent(rating.confidence)} confidence`;
};

export const switchComparison = (
  comparison: SwitchEstimate,
  rule: RouterSwitchPolicy['returnRule'],
) => {
  const {
    firstDeltaUsd,
    laterDeltaUsd,
    horizonDeltaUsd,
    paybackRequests,
    returnPenaltyUsd,
  } = comparison;
  const lines = [
    `Switch vs stay · catalog Δ first ${deltaUsd(firstDeltaUsd)} · later ${deltaUsd(laterDeltaUsd)} · horizon ${deltaUsd(horizonDeltaUsd)}`,
    `Payback: ${paybackRequests === undefined ? 'no finite payback' : count(paybackRequests, 'additional request')} · write premium vs reads ${usdFine(comparison.move.writePremiumUsd)}`,
  ];
  if (returnPenaltyUsd !== undefined)
    lines.push(
      `Return risk (${rule ?? 'shadow'}): ${usdFine(returnPenaltyUsd)}`,
    );
  return lines.join(' · ');
};

export const cacheLines = (cache: DecisionStats['cache']): string[] => [
  `Retained branch: ${count(cache.samples, 'sample')} · ${cache.readTokens}/${cache.promptTokens} prompt tokens read (${cache.readShare === undefined ? 'unknown' : percent(cache.readShare)}) · ${cache.writeTokens} written`,
  `Estimated loss ${costTotal(cache.loss)} · write premium vs reads ${costTotal(cache.writePremium)} (may overlap)`,
  ...cache.byCause.map(
    (row) => `${row.cause}: ${row.tokens} tokens · ${costTotal(row)}`,
  ),
];

export const diagnosticLines = (
  topic: RouterUIDiagnostic | 'holds',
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
          hasModelMismatch(decision)
            ? mismatchedDelegation(
                decision.targetProvider,
                decision.targetModelId,
              )
            : `${decision.generation ? 'delegated' : 'route'} ${decision.targetLabel} · ${decision.thinking}`,
          decision.isGenerationFailed && 'failed',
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
  const lines = topic === 'cache' ? cacheLines(stats.cache) : [];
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
      `Matrix cells · demand ${result.demand ?? 'unknown'}/3 · ${input.policy?.horizonRequests ?? 'unknown'}-request catalog upper bounds, not bills`,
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
  const references = engineRoutes(input);
  const restrictions = new Map(
    references.map((candidate) => [
      candidate,
      autoRestriction(
        candidate,
        input.mode,
        input.bypass === 'recovery',
        input.coldCreditCapUsd,
      ),
    ]),
  );
  const pool = activityPool(
    references.filter((c) => !restrictions.get(c)),
    input.advice?.activity,
  );
  const latest = history.toReversed().find((entry) => !entry.reviewOnly);
  for (const {
    id,
    pair,
    rating,
    cache: estimate,
    price,
    comparison,
  } of ordered) {
    const candidate = references.find((entry) => entry.id === id);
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
          id === input.incumbentId && 'incumbent',
          id === input.fallbackIncumbent?.id && 'fallback · stay only',
          id === result.proposedId && 'proposed',
          id === result.servedId && 'selected',
          id === result.shadow?.proposedId && 'shadow proposed',
          id === result.shadow?.servedId && 'shadow selected',
          ratingLine(rating),
          (() => {
            if (
              !candidate ||
              !('modelId' in candidate) ||
              typeof candidate.modelId !== 'string' ||
              !candidate.modelId
            )
              return 'generation timing unknown (n=0; physical identity unavailable)';
            if (!latest?.activity)
              return 'generation timing unknown (n=0; activity unavailable)';
            const samples = history
              .filter(
                (entry) =>
                  entry.profile === latest.profile &&
                  entry.activity === latest.activity &&
                  entry.targetLabel === pair.model &&
                  `${entry.targetProvider}/${entry.targetModelId}` ===
                    pair.model &&
                  entry.thinking === pair.thinking &&
                  !entry.reviewOnly &&
                  !entry.isGenerationFailed &&
                  entry.generation?.attempts === 1 &&
                  !entry.generation.modelMismatch &&
                  entry.generation.delegatedThinking === pair.thinking &&
                  typeof entry.generation.generationDurationMs === 'number' &&
                  Number.isFinite(entry.generation.generationDurationMs) &&
                  entry.generation.generationDurationMs >= 0,
              )
              .flatMap((entry) => {
                const value = entry.generation?.generationDurationMs;
                return value === undefined ? [] : [value];
              })
              .slice(-20)
              .toSorted((a, b) => a - b);
            const lower = samples[Math.floor((samples.length - 1) / 2)];
            const upper = samples[Math.floor(samples.length / 2)];
            return lower !== undefined && upper !== undefined
              ? `generation median ${latency((lower + upper) / 2)} (n=${samples.length}; latest retained profile/activity, workloads vary)`
              : 'generation timing unknown (n=0)';
          })(),
          `cache ${price?.mode ?? 'unknown'} · ${estimate?.condition ?? 'unknown'}`,
          candidate && restrictions.get(candidate),
          input.advice &&
            candidate &&
            !restrictions.get(candidate) &&
            !pool.includes(candidate) &&
            'outside Auto activity',
          comparison &&
            id !== input.incumbentId &&
            switchComparison(comparison, input.policy?.returnRule),
        ]
          .filter(Boolean)
          .join(' · '),
      );
  }
  return lines;
};
