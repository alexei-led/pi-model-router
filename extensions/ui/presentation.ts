import { modeBypassLabel } from '../modes';
import type {
  RouterTier,
  RouterUIHistoryEntry,
  RouterUIRoute,
  RouterUIRoutePreference,
  RouterUISnapshot,
} from '../types';
import { ratingLine } from './diagnostics';
import {
  count,
  latency,
  mismatchedDelegation,
  modelName,
  percent,
  replies,
  signedUsd,
  TIER_DISPLAY_ORDER,
  tierMeter,
  usd,
} from './format';
import { branchUsageLines, reliabilityLines } from './insights';
import { controlLabel, PROMPT_CONTROL_LABELS } from './notices';

/** `Opus 5.5 · high`: the model and its effort, as the strip and the Now tab show them. */
export const routeLabel = (route: RouterUIRoute, detailed = false): string =>
  `${detailed ? `${route.provider}/${route.model}` : modelName(route.model)} · ${route.modelMismatch ? 'mismatch' : route.thinking}`;

export const formatRoute = (route: RouterUIRoute | undefined): string => {
  if (!route) return 'unknown / no observed generation';
  const label = route.modelMismatch
    ? mismatchedDelegation(route.provider, route.model)
    : `${route.provider}/${route.model} · effort ${route.thinking}`;
  return `${tierMeter(route.tier)} ${route.tier} · ${label}${route.activity ? ` · activity ${route.activity}` : route.routeCell ? ` · availability cell ${route.routeCell}` : ''}`;
};

export const activityLabel = (
  route: Pick<RouterUIRoute, 'activity' | 'routeCell'>,
): string =>
  route.activity ?? (route.routeCell ? `available ${route.routeCell}` : 'base');

export const activityRoutingSummary = (snapshot: RouterUISnapshot): string =>
  `Activity routing: ${snapshot.activityRouting} · ${snapshot.activityCells.length} activity cells${snapshot.activityPreset ? ` · preset ${snapshot.activityPreset} · ${snapshot.activityCells.filter((cell) => cell.source === 'builtin').length} built-in` : ''} · session Routes editor`;

export const preferenceLine = (
  value: RouterUIRoutePreference,
  label = 'Preferred',
): string => {
  const mode = `${value.mode.mode} (${value.mode.source})`;
  if (value.status !== 'eligible')
    return `${label} · ${mode}: ${value.status === 'unknown' ? 'unknown (no registry)' : 'no text-eligible route'}`;
  const detail =
    value.bypass === 'pin'
      ? `pin ${value.route.tier}; generic route`
      : value.bypass === 'effort'
        ? 'tier effort override'
        : value.bypass === 'activity-off'
          ? 'activity routing off; generic route'
          : value.lever === 'model'
            ? value.sourceTier === value.route.tier
              ? 'mode model preference'
              : `model from ${value.sourceTier}`
            : value.lever === 'effort'
              ? 'effort step'
              : 'configured pair';
  const metadata = value.metadata;
  const facts = metadata
    ? ` · ${ratingLine(metadata.rating)} · billing ${metadata.billing} · cache ${metadata.cache} · effort sharing ${metadata.sharing} · Auto ${metadata.autoUse}${metadata.ownHistory ? ' · own history required' : ''}`
    : '';
  return `${label} · ${mode}: ${value.route.model} · effort ${value.route.thinking} · ${detail}${value.fallback ? ' · declared fallback' : ''}${facts}`;
};

export const genericRouteLines = (snapshot: RouterUISnapshot): string[] => {
  if (!snapshot.genericRoutes) return [];
  const preferences = [
    ...snapshot.genericRoutes
      .filter((row) => row.configured.model)
      .map((row) => row.preferred),
    ...snapshot.routeCells
      .filter(
        (cell) =>
          snapshot.activityRouting === 'on' &&
          (cell.current.state === 'builtin' ||
            cell.current.state === 'override'),
      )
      .map((cell) => cell.preferred),
  ];
  const facts = preferences.flatMap((value) =>
    value?.status === 'eligible' && value.metadata ? [value.metadata] : [],
  );
  const n = preferences.length;
  return [
    `Preferred text routes · rated ${facts.filter((f) => f.rating).length}/${n} · declared cache ${facts.filter((f) => f.cache !== 'unknown').length}/${n} · billing ${facts.filter((f) => f.billing !== 'unknown').length}/${n}`,
    'Preview before Auto, request checks and holds. Unknown is not free.',
    ...TIER_DISPLAY_ORDER.flatMap((tier) => {
      const row = snapshot.genericRoutes?.find((entry) => entry.tier === tier);
      if (!row?.configured.model) return [];
      return [
        `${tierMeter(tier)} ${tier} configured: ${row.configured.model} · ${row.configured.thinking} · fallbacks ${row.configured.fallbacks.join(' → ') || 'none'}`,
        preferenceLine(row.preferred),
      ];
    }),
  ];
};

export const activityRouteLines = (snapshot: RouterUISnapshot): string[] => [
  'Unlisted cells use generic tiers, if configured.',
  ...(snapshot.activityCells.length
    ? snapshot.activityCells.flatMap((cell) => {
        const preview = snapshot.routeCells.find(
          (entry) =>
            entry.activity === cell.activity &&
            entry.tier === cell.configured.tier,
        );
        return [
          `${cell.activity}/${cell.configured.tier}: configured ${cell.configured.model} · requested effort ${cell.configured.thinking}${cell.source === 'builtin' ? ' · built-in preset' : ''}`,
          `  ${
            cell.availability === 'eligible'
              ? `Text eligible: ${cell.eligible.provider}/${cell.eligible.model} · effort ${cell.eligible.thinking}`
              : cell.availability === 'disabled'
                ? 'Excluded (activity routing off)'
                : cell.availability === 'unknown'
                  ? 'Text eligibility unknown (no registry)'
                  : 'No text-eligible attempt'
          } · configured fallbacks: ${cell.fallbacks.join(' → ') || 'none'}`,
          ...(preview?.preferred ? [preferenceLine(preview.preferred)] : []),
          ...(preview?.pendingPreferred
            ? [preferenceLine(preview.pendingPreferred, 'Queued preferred')]
            : []),
        ];
      })
    : ['No configured activity overrides.']),
];

export const formatMode = (snapshot: RouterUISnapshot): string =>
  `${snapshot.mode.mode} (${snapshot.mode.source})${modeBypassLabel(snapshot.modeBypass)}`;

/** Source note for a switch-policy control shown with its effective value. */
export const policySourceNote = (
  snapshot: RouterUISnapshot,
  key: string,
): string => {
  const source = Object.hasOwn(snapshot.policySources, key)
    ? snapshot.policySources[key as keyof RouterUISnapshot['policySources']]
    : undefined;
  return source === 'mode'
    ? ` (mode ${snapshot.mode.mode})`
    : source === 'session'
      ? snapshot.mode.mode === 'balanced'
        ? ' (session)'
        : ' (session, overrides mode)'
      : source
        ? ` (${source})`
        : '';
};

export const routerTone = (
  snapshot: RouterUISnapshot,
): 'error' | 'warning' | 'accent' =>
  snapshot.lifecycle === 'failed'
    ? 'error'
    : snapshot.actual?.modelMismatch ||
        snapshot.switchCost?.reason === 'cost-held' ||
        ['timeout', 'fallback', 'budget'].includes(snapshot.lifecycle)
      ? 'warning'
      : 'accent';

/** Keep pending intent separate from the route that actually ran. */
export const pendingSummary = (s: RouterUISnapshot): string => {
  const pending = s.pendingControls;
  const pin =
    pending && pending.pin !== s.controls.pin
      ? pending.pin === 'auto'
        ? 'unpin'
        : `pin ${pending.pin}`
      : undefined;
  const mode =
    pending && pending.mode !== s.controls.mode
      ? pending.mode
        ? `mode ${pending.mode}`
        : 'inherit mode'
      : undefined;
  const effort = s.runtime?.queuedEffort;
  return [
    effort && `effort ${effort}`,
    pin,
    mode,
    pending && !pin && !mode && 'settings',
    s.pendingRoutes && 'route edits',
  ]
    .filter(Boolean)
    .join(' · ');
};

const tierRank = (tier: RouterTier): number => TIER_DISPLAY_ORDER.indexOf(tier);

/** Only adjacent known generation targets establish a switch; reviews are not generation. */
export const observedRouteChanges = (
  history: readonly RouterUIHistoryEntry[],
) => {
  const changes: {
    kind: 'model' | 'effort' | 'observed';
    from?: RouterUIRoute;
    to: RouterUIRoute;
    reason?: string | undefined;
  }[] = [];
  let previous: RouterUIRoute | undefined;
  for (const entry of history.slice(-50)) {
    if (entry.reviewOnly) continue;
    const current = entry.actual;
    if (entry.afterGap) previous = undefined;
    if (!current || current.modelMismatch || entry.failed) {
      previous = undefined;
      continue;
    }
    const kind = !previous
      ? 'observed'
      : previous.provider !== current.provider ||
          previous.model !== current.model
        ? 'model'
        : previous.thinking !== current.thinking
          ? 'effort'
          : undefined;
    if (kind)
      changes.push({
        kind,
        ...(previous ? { from: previous } : {}),
        to: current,
        reason: entry.reason,
      });
    previous = current;
  }
  return changes;
};

/** Direction of the latest observed route change in tier terms. */
const lastMove = (
  history: readonly RouterUIHistoryEntry[],
): 'up' | 'down' | 'same' | undefined => {
  const last = observedRouteChanges(history).at(-1);
  if (!last?.from) return undefined;
  const delta = tierRank(last.to.tier) - tierRank(last.from.tier);
  return delta > 0 ? 'up' : delta < 0 ? 'down' : 'same';
};

const adviceFault = (
  outcome: NonNullable<RouterUISnapshot['advice']>['outcome'],
): string | undefined => {
  switch (outcome) {
    case 'deadline':
      return '! timed out';
    case 'unavailable':
      return '! unavailable';
    case 'invalid-response':
      return '! bad answer';
    case 'input-too-large':
      return '! input too large';
    case 'network-error':
      return '! network error';
    case 'http-error':
      return '! http error';
    case 'uncertain':
      return '= unsure';
    case 'cancelled':
      return '= cancelled';
    default:
      return undefined;
  }
};

const moveGlyph = (move: ReturnType<typeof lastMove>): string =>
  move === 'up' ? '↑ stronger' : move === 'down' ? '↓ cheaper' : '= fits';

/**
 * A glyph and at most three words for the strip: `↑` stronger, `↓` cheaper,
 * `=` stays, `…` waits, `!` fault, `⏵` pin. `routeReason` keeps the sentence.
 */
export const shortReason = (snapshot: RouterUISnapshot): string => {
  if (snapshot.lifecycle === 'choosing') return '… choosing';
  if (snapshot.lifecycle === 'cancelled') return '= cancelled';
  if (snapshot.lifecycle === 'failed') return '! failed · /router log';
  if (snapshot.actual?.modelMismatch) return '! mismatch';
  if (snapshot.lifecycle === 'fallback') return '! fallback';
  if (snapshot.lifecycle === 'budget') return '↓ over budget';
  if (snapshot.costRecovery) return '↑ cost recovery';
  if (snapshot.reason === 'escalation') return '↑ tool errors';
  const engine = snapshot.runtime?.lastEngine?.result;
  if (engine?.reason === 'intercom-cost') return '= kept warm';
  if (engine?.servedId && engine.proposedId !== engine.servedId)
    return `… held: ${engine.reason}`;
  const switchCost = snapshot.switchCost;
  if (switchCost?.reason === 'cost-held') {
    const { advised, actual } = snapshot;
    const cheaper =
      advised && actual && tierRank(advised.tier) < tierRank(actual.tier);
    return `… ${cheaper ? 'cheaper' : 'stronger'}, waiting`;
  }
  const move = lastMove(snapshot.history);
  if (switchCost?.reason === 'strong-advice')
    return move === 'down' ? '↓ clearly cheaper' : '↑ clearly stronger';
  if (
    switchCost?.reason === 'effort-cache-shared' ||
    switchCost?.reason === 'effort-cache-unknown'
  )
    return '= effort changed';
  if (
    switchCost?.reason === 'within-policy' ||
    switchCost?.reason === 'cost-unknown'
  )
    return moveGlyph(move);
  if (snapshot.reuse) return '= reused';
  if (snapshot.bypassReason === 'pinned' || snapshot.reason === 'pinned')
    return '⏵ pinned';
  const advice = snapshot.advice;
  if (!advice) return '= baseline';
  return adviceFault(advice.outcome) ?? moveGlyph(move);
};

export const routeReason = (snapshot: RouterUISnapshot): string => {
  const reason = ordinaryRouteReason(snapshot);
  const control = snapshot.promptControl;
  return control &&
    snapshot.lifecycle !== 'off' &&
    snapshot.lifecycle !== 'choosing'
    ? `${reason} · ${controlLabel(control)}: ${PROMPT_CONTROL_LABELS[control.outcome]}`
    : reason;
};

const ordinaryRouteReason = (snapshot: RouterUISnapshot): string => {
  if (snapshot.lifecycle === 'off') return 'Router off';
  if (snapshot.lifecycle === 'choosing') return 'Choosing route';
  if (snapshot.lifecycle === 'cancelled') return 'Cancelled';
  if (snapshot.lifecycle === 'failed') return 'Generation failed · /router log';
  if (snapshot.lifecycle === 'fallback') return 'Explicit generation fallback';
  const engine = snapshot.runtime?.lastEngine?.result;
  if (engine?.servedId && engine.proposedId !== engine.servedId)
    return `Incumbent retained · ${engine.reason}`;
  if (snapshot.lifecycle === 'budget')
    return 'Over soft budget · baseline kept';
  if (snapshot.costRecovery) return 'Cost recovery · balanced high route';
  if (snapshot.reason === 'escalation')
    return 'Repeated tool failure · escalated one tier';
  if (
    snapshot.reuse === 'continuation' &&
    snapshot.advice?.source === 'review' &&
    snapshot.advice?.outcome !== 'selected' &&
    snapshot.advice?.outcome !== undefined
  )
    return `Background review ${snapshot.advice.outcome} · current route retained`;
  const switchCost = snapshot.switchCost;
  if (switchCost?.reason === 'cost-held')
    return `Recommended ${formatRoute(snapshot.advised)} · held: ${usd(switchCost.switchUsd)} vs ${usd(switchCost.stayUsd)} over ${switchCost.horizonRequests} requests`;
  if (switchCost?.reason === 'strong-advice')
    return `Strong advice accepted · ${usd(switchCost.switchUsd)} vs ${usd(switchCost.stayUsd)} estimated`;
  if (
    switchCost?.reason === 'effort-cache-shared' ||
    switchCost?.reason === 'effort-cache-unknown'
  ) {
    if (snapshot.actual?.modelMismatch)
      return 'Model mismatch · effort unknown';
    return switchCost.reason === 'effort-cache-shared'
      ? 'Effort changed · same model, cache-compatible'
      : 'Effort changed · same model, cache behavior unknown';
  }
  if (switchCost?.reason === 'within-policy')
    return `Model switch accepted · ${usd(switchCost.switchUsd)} estimated over ${switchCost.horizonRequests} requests`;
  if (switchCost?.reason === 'cost-unknown')
    return 'Model switch accepted · cost or cache pricing unknown';
  if (snapshot.lifecycle === 'continuation')
    return 'Tool route reused · no new advice';
  if (snapshot.reuse) return 'Route reused · no new advice';
  if (snapshot.bypassReason === 'pinned')
    return 'Pinned route · advice skipped';
  const advice = snapshot.advice;
  if (!advice)
    return snapshot.reason === 'pinned' ? 'Pinned route' : 'Baseline route';
  const took =
    advice.latencyMs === undefined ? '' : ` · ${latency(advice.latencyMs)}`;
  switch (advice.outcome) {
    case 'selected':
      return `Classifier advice accepted${took}`;
    case 'deadline':
      return 'Classifier timed out · baseline kept';
    case 'uncertain':
      return 'Classifier abstained · baseline kept';
    case 'cancelled':
      return 'Classifier cancelled';
    case 'unavailable':
      return 'Classifier unavailable · baseline kept';
    case 'invalid-response':
      return 'Classifier answer invalid · baseline kept';
    case 'input-too-large':
      return 'Classifier input too large · baseline kept';
    case 'network-error':
      return 'Classifier network error · baseline kept';
    case 'http-error':
      return 'Classifier HTTP error · baseline kept';
  }
};

export const textBar = (fraction: number, size = 10): string => {
  const count = Math.max(0, Math.min(size, Math.round(fraction * size)));
  const [filled, empty] = process.env.TERM === 'dumb' ? ['#', '-'] : ['█', '░'];
  return `[${filled?.repeat(count)}${empty?.repeat(size - count)}]`;
};

export const budgetLines = (snapshot: RouterUISnapshot): string[] => {
  const cost = snapshot.accumulatedCost;
  const budget = snapshot.controls.budget;
  const known = cost !== undefined && Number.isFinite(cost) && cost >= 0;
  return [
    'Soft generation budget · session',
    !budget
      ? `Budget unset · cost ${usd(cost)}`
      : !known
        ? `Cost unknown / ${usd(budget)}`
        : `${textBar(cost / budget)} ${percent(cost / budget)} · ${usd(cost)} / ${usd(budget)}`,
    'Catalog prices. Not a bill or cap. Advice excluded.',
  ];
};

export const retainedGenerations = (
  history: readonly RouterUIHistoryEntry[],
): RouterUIHistoryEntry[] =>
  history.slice(-50).filter((entry) => !entry.reviewOnly);

export const routeTimeline = (
  history: readonly RouterUIHistoryEntry[],
): string[] => {
  const changes = observedRouteChanges(history);
  if (!changes.length) return ['No retained generation targets.'];
  const identity = (value: RouterUIRoute) =>
    `${tierMeter(value.tier)} ${routeLabel(value)}`;
  return changes
    .slice(-4)
    .map(
      (change) =>
        `${change.kind === 'model' ? 'Model switch' : change.kind === 'effort' ? 'Effort change' : 'Observed'}: ${change.from ? `${identity(change.from)} → ` : ''}${identity(change.to)}${change.reason ? ` · ${change.reason}` : ''}`,
    );
};

/** Only explicit continuation/review markers join neighboring generations. */
export const recentDecisions = (
  history: readonly RouterUIHistoryEntry[],
): string[] => {
  const groups: {
    first: RouterUIHistoryEntry;
    last: RouterUIHistoryEntry;
    requests: number;
  }[] = [];
  for (const entry of retainedGenerations(history)) {
    const previous = groups.at(-1);
    if (
      previous?.last.actual &&
      !previous.last.failed &&
      !entry.afterGap &&
      entry.actual &&
      (entry.reuse === 'continuation' ||
        entry.reuse === 'same-turn' ||
        entry.advice?.source === 'review')
    ) {
      previous.last = entry;
      previous.requests++;
    } else groups.push({ first: entry, last: entry, requests: 1 });
  }
  return groups
    .slice(-4)
    .reverse()
    .map(({ first, last, requests }) => {
      const identity = (entry: RouterUIHistoryEntry) =>
        entry.actual
          ? `${tierMeter(entry.actual.tier)} ${routeLabel(entry.actual)}`
          : 'unknown';
      const start = identity(first);
      const end = identity(last);
      return `${count(requests, 'request')} · ${start}${start === end ? '' : ` → ${end}`} · ${last.failed ? 'failed' : (first.reason ?? 'unknown')}`;
    });
};

export const historyStatus = (snapshot: RouterUISnapshot): string =>
  !snapshot.loggingEnabled
    ? 'History collection is off · /router log on'
    : snapshot.history.length
      ? 'History collection is on · last 50 observations'
      : 'History collection is on · no decisions retained yet';

export const classifierStatus = (
  snapshot: RouterUISnapshot,
  selected: string | undefined,
): string => {
  if (!snapshot.privacy.advisorEnabled)
    return 'Disabled · set advisor.enabled in user configuration';
  if (!selected) return 'Not configured · select a classifier';
  const model = snapshot.classifiers.find((entry) => entry.model === selected);
  if (!model) return 'Not registered · load its Pi provider extension';
  if (!model.textInput)
    return 'Unsupported input · select a text-capable classifier';
  if (!snapshot.privacy.approvedModels.includes(selected))
    return 'Not approved for this profile · edit user configuration';
  return 'Eligible to ask · Pi checks credentials at request time';
};

export const classifierLines = (
  snapshot: RouterUISnapshot,
  selected: string | undefined,
): string[] => {
  const last = snapshot.lastAdvice ?? snapshot.advice;
  const context = snapshot.privacy.context;
  return [
    ...(selected !== snapshot.controls.advisor
      ? [`Preview: ${selected ?? 'none'} · not active`]
      : []),
    classifierStatus(snapshot, selected),
    `Model  ${snapshot.controls.advisor ?? 'not configured'}`,
    `Advice ${snapshot.privacy.advisorEnabled ? 'on' : 'off'} · ${snapshot.profile}`,
    ...(last
      ? [
          `Last observed advice: ${last.outcome}${last.latencyMs === undefined ? '' : ` · ${latency(last.latencyMs)}`}`,
          `Operation model: ${last.advisor} · ${last.source ?? 'source unreported'}${last.profile ? ` · profile ${last.profile}` : ''}`,
          ...(last.phaseOutcome
            ? [
                `Goal: ${last.goal ?? 'unknown'} · phase: ${last.phase ?? 'unknown'} (${last.phaseOutcome})`,
              ]
            : []),
        ]
      : ['No classifier calls observed.']),
    'Privacy: bounded user, dialogue and permitted tool text only. No images, thinking or tool arguments. Secret masking can miss sensitive text.',
    ...(context
      ? [
          `Previous turns ${context.previousTurns} · loop messages ${context.currentLoopMessages} · tool results ${context.toolResults}`,
        ]
      : []),
    ...(snapshot.runtime
      ? reliabilityLines(snapshot.runtime.decisionStats)
      : []),
    'Model selection is session-only; approval and credentials stay in user config.',
    'None skips advice · /router reload restores config.',
  ];
};

interface TierUsage {
  replies: number;
  costUsd: number | undefined;
  unpriced: number;
}

const tierUsage = (
  retained: readonly RouterUIHistoryEntry[],
): Map<RouterTier, TierUsage> => {
  const byTier = new Map<RouterTier, TierUsage>();
  for (const entry of retained) {
    const tier = entry.actual?.tier;
    if (!tier) continue;
    const row = byTier.get(tier) ?? {
      replies: 0,
      costUsd: undefined,
      unpriced: 0,
    };
    row.replies += 1;
    if (entry.generationCostUsd !== undefined)
      row.costUsd = (row.costUsd ?? 0) + entry.generationCostUsd;
    else row.unpriced++;
    byTier.set(tier, row);
  }
  return byTier;
};

export const usageSummary = (snapshot: RouterUISnapshot): string[] => {
  const retained = retainedGenerations(snapshot.history);
  const branch = snapshot.runtime
    ? branchUsageLines(snapshot.runtime.decisionStats)
    : [];
  if (!retained.length)
    return [
      historyStatus(snapshot),
      'Send a new request with history on to collect decisions.',
      ...branch,
    ];
  const costs = retained.flatMap((entry) =>
    entry.generationCostUsd === undefined ? [] : [entry.generationCostUsd],
  );
  const changes = observedRouteChanges(snapshot.history);
  const switches = changes.filter((change) => change.kind === 'model').length;
  const efforts = changes.filter((change) => change.kind === 'effort').length;
  const total = costs.length
    ? usd(costs.reduce((sum, cost) => sum + cost, 0))
    : 'unknown';
  const unpriced = retained.length - costs.length;
  const unknownRoutes = retained.filter((entry) => !entry.actual).length;
  const byTier = tierUsage(retained);
  const comparison = snapshot.comparison;
  // Below half a cent both sides read as `<$0.01` and the difference says nothing.
  const comparable =
    comparison !== undefined &&
    Math.max(comparison.yourUsd, comparison.routedUsd) >= 0.005;
  return [
    historyStatus(snapshot),
    `Profile ${snapshot.profile} · delegated tiers`,
    `${total} catalog · ${replies(retained.length)}`,
    `${count(switches, 'switch', 'switches')} · ${count(efforts, 'effort change')}${unknownRoutes ? ` · ${count(unknownRoutes, 'unknown route')}` : ''}`,
    ...(unpriced ? [`${replies(unpriced)} unpriced: unknown, not free`] : []),
    '',
    ...TIER_DISPLAY_ORDER.flatMap((tier) => {
      const row = byTier.get(tier);
      return row
        ? [
            `${tierMeter(tier).padEnd(4)} ${tier.padEnd(6)} ${textBar(row.replies / retained.length)} ${replies(row.replies)} ${usd(row.costUsd)}${row.unpriced ? ` · ${row.unpriced} unpriced` : ''}`,
          ]
        : [];
    }),
    ...(comparison && comparable
      ? [
          '',
          `Same tokens on ${modelName(comparison.model)}: ${usd(comparison.yourUsd)} vs ${usd(comparison.routedUsd)} routed`,
          `${signedUsd(comparison.routedUsd - comparison.yourUsd, comparison.yourUsd)} · estimate over ${comparison.replies}/${retained.length} retained decisions (matched single-attempt replies)`,
        ]
      : []),
    'Catalog prices, not a bill. Advice excluded.',
    ...branch,
  ];
};
