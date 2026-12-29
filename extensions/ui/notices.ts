import type { CachePricingTarget } from '../economics/cache';
import { priceInputAtReads } from '../economics/horizon';
import { isCount } from '../economics/tariff';
import type { PromptControl, RouterTier, RoutingDecision } from '../types';
import { compactCount, decisionLabel, TIER_DISPLAY_ORDER, usd } from './format';

export const thinkingUnchanged = (level: string): string =>
  `Router thinking unchanged: '${level}' leaves no eligible route.`;

export const thinkingSet = (
  level: string,
  adjusted: readonly string[],
): string =>
  `Router thinking set to ${level}${adjusted.length > 0 ? `; ${adjusted.join(', ')}` : ''}`;

const rank = (tier: RouterTier): number => TIER_DISPLAY_ORDER.indexOf(tier);

/** Short reason for a finished decision: a glyph and at most three words. */
export const decisionReason = (
  decision: RoutingDecision,
  previous?: RoutingDecision,
): string => {
  switch (decision.reasonCode) {
    case 'pinned':
      return '⏵ pinned';
    case 'escalation':
      return '↑ tool errors';
    case 'budget':
      return '↓ over budget';
    case 'fallback':
      return '! fallback';
    case 'cost-recovery':
      return '↑ cost recovery';
    case 'continuation':
      return '= reused';
    default:
      break;
  }
  if (!previous)
    return decision.reasonCode === 'classifier' ? '= fits' : '= baseline';
  const delta = rank(decision.tier) - rank(previous.tier);
  return delta > 0 ? '↑ stronger' : delta < 0 ? '↓ cheaper' : '= fits';
};

const sameModel = (left: RoutingDecision, right: RoutingDecision): boolean =>
  left.targetProvider === right.targetProvider &&
  left.targetModelId === right.targetModelId;

/**
 * One line for a model change between turns, or undefined. An effort-only
 * change, a different profile, a review, or a first decision does not notify.
 */
export const modelChangeNotice = (
  previous: RoutingDecision | undefined,
  next: RoutingDecision,
): string | undefined => {
  if (
    !previous ||
    previous.reviewOnly ||
    next.reviewOnly ||
    previous.profile !== next.profile ||
    sameModel(previous, next)
  )
    return undefined;
  return `Model changed: ${decisionLabel(previous)} → ${decisionLabel(next)} · ${decisionReason(next, previous)}`;
};

/** Informational only: price the same measured context, not a request or a bill. */
export const manualModelCostNotice = (
  previous: CachePricingTarget,
  selected: CachePricingTarget,
  tokens: number | null | undefined,
): string | undefined => {
  if (!tokens || !isCount(tokens) || tokens > selected.model.contextWindow)
    return;
  if (
    previous.model.provider === selected.model.provider &&
    previous.model.id === selected.model.id
  )
    return;
  const priorCold = priceInputAtReads(previous, tokens, 0);
  const cold = priceInputAtReads(selected, tokens, 0);
  if (
    priorCold === undefined ||
    cold === undefined ||
    cold - priorCold < 0.1 ||
    cold < 1.25 * priorCold
  )
    return;
  const warm = priceInputAtReads(selected, tokens, tokens);
  const low = warm === undefined ? undefined : Math.min(cold, warm);
  const high = warm === undefined ? undefined : Math.max(cold, warm);
  const next = low === high ? usd(low) : `${usd(low)}–${usd(high)}`;
  return `Cost ↑ · ${compactCount(tokens)} input · cold ${usd(cold)} · next ${next} · catalog`;
};

export const PROMPT_CONTROL_LABELS = {
  applied: 'one-turn control',
  'no-eligible-tier': 'no eligible tier in that direction',
  'no-supported-effort': 'no supported effort in that direction',
  'effort-override': 'session effort override wins',
  pinned: 'pin wins',
  budget: 'soft budget wins',
  safeguard: 'route safeguard wins',
} as const;

export const controlLabel = (control: PromptControl) =>
  control.source === 'queue'
    ? `effort ${control.keyword === 'morethink' ? 'up' : 'down'}`
    : control.keyword;

export const queuedEffortNotice = (control: PromptControl | undefined) => {
  if (control?.source === 'keyword-over-queue')
    return `Queued effort skipped: explicit ${control.keyword} takes precedence.`;
  if (control?.source === 'queue' && control.outcome !== 'applied')
    return `Queued effort skipped: ${PROMPT_CONTROL_LABELS[control.outcome]}.`;
  return;
};
