import { isObjectRecord, isRouterTier, isThinkingLevel } from '../domain';
import type { CacheLoss } from '../economics/cache';
import {
  type EngineChoice,
  type EngineInput,
  engineRoutes,
  validEngineMatrix,
} from '../engine/selection';
import {
  type Billing,
  ROUTER_ACTIVITIES,
  ROUTER_TIERS,
  type RouterTier,
  type RoutingDecision,
  type RoutingEngine,
} from '../types';

const reasons = [
  'table',
  'ranked',
  'unrated-table',
  'unrated-incumbent',
  'bypass',
  'stale',
  'votes',
  'dwell',
  'mass',
  'payback',
  'progress',
  'intercom-cost',
  'activity',
  'quota-held',
  'excluded',
  'recovery-only',
  'cold-credit-unknown',
  'cold-credit-cap',
] as const satisfies readonly EngineChoice['reason'][];
const bypasses = [
  'pin',
  'budget',
  'invalid-continuation',
  'control',
  'recovery',
  'native',
  'reuse',
  'no-advice',
] as const satisfies readonly EngineInput['bypass'][];
const causes = [
  'expired',
  'lookback',
  'model-switch',
  'effort-switch',
  'unknown',
] as const satisfies readonly CacheLoss['cause'][];

/** No candidate IDs, policy, cache state or provider response identity. */
export interface DecisionObservation {
  engine: RoutingEngine;
  reason: (typeof reasons)[number];
  bypass?: (typeof bypasses)[number];
  selectedTier: RouterTier;
  selectionMatched: boolean;
  selectedBilling?: Billing;
  /** Applied catalog comparison with a continuing incumbent, not usage. */
  horizonDeltaUsd?: number;
  shadowReason?: (typeof reasons)[number];
  shadowTier?: RouterTier;
  /** Exact model and effort agreement after both movement gates. */
  shadowAgrees?: boolean;
  lossCause?: CacheLoss['cause'];
  lossTokens?: number;
  lossUsd?: number;
  writePremiumUsd?: number;
}

export const isBilling = (value: unknown): value is Billing =>
  value === 'credits' || value === 'plan' || value === 'unknown';

export const isClassifierRequestId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);

export const isAmount = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

export const isTokenCount = (value: unknown): value is number =>
  isAmount(value) && Number.isSafeInteger(value);

const maxCandidates = ROUTER_TIERS.length * (ROUTER_ACTIVITIES.length + 1);

// Resolve ephemeral IDs locally. A fallback can differ from the selected pair.
const projectEngine = (decision: RoutingDecision) => {
  const engine = decision.engine;
  if (!isObjectRecord(engine)) return;
  const { input, result, routes, loss } = engine;
  if (
    !isObjectRecord(input) ||
    !isObjectRecord(result) ||
    !Array.isArray(routes) ||
    !Array.isArray(input.candidates) ||
    input.candidates.length > maxCandidates ||
    routes.length >
      input.candidates.length + (input.fallbackIncumbent ? 1 : 0) ||
    (input.fallbackIncumbent &&
      (!input.candidates.every(isObjectRecord) || !validEngineMatrix(input)))
  )
    return;
  const pairFor = (id?: string) => {
    if (typeof id !== 'string' || !id) return;
    const pair = routes.find((entry) => entry?.id === id)?.pair;
    return pair &&
      isRouterTier(pair.tier) &&
      isThinkingLevel(pair.thinking) &&
      typeof pair.model === 'string' &&
      pair.model
      ? pair
      : undefined;
  };
  const selected = pairFor(result.servedId);
  if (!selected) return;
  const candidate = engineRoutes(input).find(
    (entry) => entry?.id === result.servedId,
  );
  const alternative = pairFor(result.shadow?.servedId);
  return {
    engine: result.engine,
    reason: result.reason,
    bypass: input.bypass,
    selectedTier: selected.tier,
    selectionMatched:
      selected.tier === decision.tier &&
      selected.model === decision.targetLabel &&
      selected.thinking === decision.thinking,
    selectedBilling: candidate?.billing,
    horizonDeltaUsd:
      input.continuing &&
      input.incumbentId &&
      input.incumbentId !== result.servedId
        ? candidate?.horizonDeltaUsd
        : undefined,
    shadowReason: result.shadow?.reason,
    shadowTier: alternative?.tier,
    shadowAgrees:
      alternative &&
      alternative.model === selected.model &&
      alternative.thinking === selected.thinking,
    lossCause: loss?.cause,
    lossTokens: loss?.tokens,
    lossUsd: loss?.lossUsd,
    writePremiumUsd: loss?.writePremiumUsd,
  };
};

/** Apply the same field allowlist on first capture, repeated saves and restore. */
export const decisionObservation = (
  decision: RoutingDecision,
  generation: RoutingDecision['generation'],
): DecisionObservation | undefined => {
  if (decision.reviewOnly) return;
  const value =
    decision.engine === undefined
      ? decision.observation
      : projectEngine(decision);
  if (!isObjectRecord(value)) return;
  const { engine, selectedTier, selectionMatched, horizonDeltaUsd } = value;
  const reason = reasons.find((entry) => entry === value.reason);
  if (
    (engine !== 'auto' && engine !== 'table' && engine !== 'shadow') ||
    !reason ||
    !isRouterTier(selectedTier) ||
    typeof selectionMatched !== 'boolean' ||
    (selectionMatched && selectedTier !== decision.tier)
  )
    return;
  const copy: DecisionObservation = {
    engine,
    reason,
    selectedTier,
    selectionMatched,
  };
  const bypass = bypasses.find((entry) => entry === value.bypass);
  if (reason === 'bypass' && bypass) copy.bypass = bypass;
  if (isBilling(value.selectedBilling))
    copy.selectedBilling = value.selectedBilling;
  if (engine === 'shadow') {
    const shadowReason = reasons.find((entry) => entry === value.shadowReason);
    if (shadowReason) {
      copy.shadowReason = shadowReason;
      if (
        isRouterTier(value.shadowTier) &&
        typeof value.shadowAgrees === 'boolean'
      ) {
        copy.shadowTier = value.shadowTier;
        copy.shadowAgrees = value.shadowAgrees;
      }
    }
  }
  if (
    !generation ||
    generation.modelMismatch ||
    generation.contextTruncated ||
    decision.isGenerationFailed
  )
    return copy;
  if (
    selectionMatched &&
    typeof horizonDeltaUsd === 'number' &&
    isAmount(Math.abs(horizonDeltaUsd))
  )
    copy.horizonDeltaUsd = horizonDeltaUsd;
  const cause = causes.find((entry) => entry === value.lossCause);
  if (
    cause &&
    isTokenCount(value.lossTokens) &&
    isTokenCount(generation.inputTokens) &&
    isTokenCount(generation.cacheWriteTokens) &&
    value.lossTokens <= generation.inputTokens + generation.cacheWriteTokens
  ) {
    copy.lossCause = cause;
    copy.lossTokens = value.lossTokens;
    if (isAmount(value.lossUsd)) copy.lossUsd = value.lossUsd;
    if (isAmount(value.writePremiumUsd))
      copy.writePremiumUsd = value.writePremiumUsd;
  }
  return copy;
};

/** A stored observation must already be a flat, canonical projection. */
export const hasValidObservation = (decision: RoutingDecision): boolean => {
  if (decision.engine !== undefined) return false;
  const { observation, generation } = decision;
  if (
    generation &&
    (generation.reportedModel !== undefined ||
      (generation.billing !== undefined && !isBilling(generation.billing)) ||
      (generation.quotaHeld !== undefined &&
        typeof generation.quotaHeld !== 'boolean') ||
      (generation.effortOverride !== undefined &&
        typeof generation.effortOverride !== 'boolean') ||
      (generation.modelMismatch !== undefined &&
        typeof generation.modelMismatch !== 'boolean'))
  )
    return false;
  if (observation === undefined) return true;
  const copy = decisionObservation(decision, generation);
  return (
    isObjectRecord(copy) &&
    isObjectRecord(observation) &&
    Object.keys(observation).every(
      (key) => Object.hasOwn(copy, key) && observation[key] === copy[key],
    )
  );
};
