import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { MAX_DEBUG_HISTORY } from './constants';
import {
  isObjectRecord,
  isRouterActivity,
  isRouterMode,
  isRouterTier,
  isThinkingLevel,
  parseCanonicalModelRef,
} from './domain';
import {
  decisionObservation,
  hasValidObservation,
  isAmount,
  isBilling,
  isClassifierRequestId,
} from './observability/records';
import type {
  CacheCostShadow,
  ClassifierContextMetrics,
  ClassifierDiagnostics,
  GenerationDiagnostics,
  PersistedStateInput,
  RouteRecommendation,
  RouterLastProfileState,
  RouterPersistedState,
  RouterPinByProfile,
  RoutingDecision,
  SwitchCostDiagnostic,
} from './types';
import {
  ADVICE_SOURCES,
  CLASSIFIER_OUTCOMES,
  CLASSIFIER_RESPONSE_ISSUES,
  CLASSIFIER_SELECTION_BASES,
  GENERATION_TRANSITIONS,
  isAdvisorOutcome,
  isBypassReason,
  isRoutingReasonCode,
  MODE_LEVERS,
  MODE_SOURCES,
  PANEL_LAYOUTS,
  PROMPT_CONTROL_OUTCOMES,
  PROMPT_KEYWORDS,
  ROUTER_PHASES,
  STRIP_PLACEMENTS,
  SWITCH_COST_REASONS,
} from './types';

const validLayout = (layout: unknown) =>
  isObjectRecord(layout) &&
  Object.keys(layout).every((k) => k === 'placement' || k === 'panel') &&
  (layout.placement === undefined ||
    STRIP_PLACEMENTS.some((v) => v === layout.placement)) &&
  (layout.panel === undefined || PANEL_LAYOUTS.some((v) => v === layout.panel));

const LAST_PROFILE_STATE_FILE = 'model-router-state.json';

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const isModelRef = (value: unknown) => {
  if (typeof value !== 'string') return false;
  try {
    parseCanonicalModelRef(value);
    return true;
  } catch {
    return false;
  }
};

// Historical snapshots remain readable, but obsolete prompt-derived sources
// are sanitized to `legacy` and never become live routing behavior again.
const OBSOLETE_REASON_CODES = new Set([
  'custom-rule',
  'micro-mechanical',
  'heuristic',
  'safety-floor',
  'budget-floor-conflict',
]);
const isPersistedReasonCode = (value: unknown): boolean =>
  isRoutingReasonCode(value) ||
  (typeof value === 'string' && OBSOLETE_REASON_CODES.has(value));

const isRouteRecommendation = (value: unknown): value is RouteRecommendation =>
  isObjectRecord(value) &&
  isRouterTier(value.tier) &&
  isModelRef(value.model) &&
  isThinkingLevel(value.thinking) &&
  (value.activity === undefined || isRouterActivity(value.activity));
const isSwitchCost = (value: unknown): value is SwitchCostDiagnostic =>
  isObjectRecord(value) &&
  SWITCH_COST_REASONS.some((reason) => reason === value.reason) &&
  Number.isSafeInteger(value.horizonRequests) &&
  Number(value.horizonRequests) >= 1 &&
  Number(value.horizonRequests) <= 20 &&
  ['stayUsd', 'switchUsd', 'rebuildUsd'].every(
    (key) =>
      value[key] === undefined ||
      (isFiniteNumber(value[key]) && value[key] >= 0),
  ) &&
  (value.incrementalUsd === undefined ||
    isFiniteNumber(value.incrementalUsd)) &&
  (value.steadyDeltaUsd === undefined ||
    isFiniteNumber(value.steadyDeltaUsd)) &&
  typeof value.confidenceOverride === 'boolean';

const isDecisionBase = (value: unknown): value is RoutingDecision =>
  isObjectRecord(value) &&
  isRouterTier(value.tier) &&
  isThinkingLevel(value.thinking) &&
  (value.activity === undefined || isRouterActivity(value.activity)) &&
  (value.routeCell === undefined || isRouterActivity(value.routeCell)) &&
  (value.escalatedFrom === undefined || isRouterTier(value.escalatedFrom)) &&
  (value.costRecovery === undefined ||
    typeof value.costRecovery === 'boolean') &&
  isFiniteNumber(value.timestamp) &&
  ['profile', 'targetProvider', 'targetModelId', 'targetLabel'].every(
    (key) => typeof value[key] === 'string',
  ) &&
  (value.reasonCode === undefined
    ? typeof value.reasoning === 'string'
    : isPersistedReasonCode(value.reasonCode)) &&
  (value.advisor === undefined || isAdvisorOutcome(value.advisor)) &&
  (value.adviceSource === undefined ||
    ADVICE_SOURCES.some((source) => source === value.adviceSource)) &&
  (value.proposedRoute === undefined ||
    isRouteRecommendation(value.proposedRoute)) &&
  (value.switchCost === undefined || isSwitchCost(value.switchCost)) &&
  [
    'isClassifier',
    'isFallback',
    'isBudgetForced',
    'isGenerationFailed',
    'reviewOnly',
  ].every((key) => value[key] === undefined || typeof value[key] === 'boolean');
const isDecision = (value: unknown): value is RoutingDecision =>
  isDecisionBase(value) && hasValidObservation(value);
const isMap = (value: unknown, validate: (entry: unknown) => boolean) =>
  isObjectRecord(value) &&
  Object.entries(value).every(
    ([key, entry]) => key !== '__proto__' && validate(entry),
  );

export const isRouterLastProfileState = (
  value: unknown,
): value is RouterLastProfileState =>
  isObjectRecord(value) &&
  typeof value.selectedProfile === 'string' &&
  value.selectedProfile.length > 0 &&
  typeof value.timestamp === 'number';

export const loadLastRouterProfile = (
  agentDir = getAgentDir(),
): string | undefined => {
  try {
    const value: unknown = JSON.parse(
      readFileSync(join(agentDir, LAST_PROFILE_STATE_FILE), 'utf8'),
    );
    return isRouterLastProfileState(value) ? value.selectedProfile : undefined;
  } catch {
    return undefined;
  }
};

export const saveLastRouterProfile = (
  selectedProfile: string,
  agentDir = getAgentDir(),
): boolean => {
  const state: RouterLastProfileState = {
    selectedProfile,
    timestamp: Date.now(),
  };
  try {
    writeFileSync(
      join(agentDir, LAST_PROFILE_STATE_FILE),
      `${JSON.stringify(state, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    return true;
  } catch {
    return false;
  }
};

export const isRouterPersistedState = (
  value: unknown,
): value is RouterPersistedState => {
  if (!isObjectRecord(value)) return false;
  return (
    (value.ownerSessionId === undefined ||
      (typeof value.ownerSessionId === 'string' &&
        value.ownerSessionId.length > 0)) &&
    typeof value.enabled === 'boolean' &&
    typeof value.selectedProfile === 'string' &&
    isFiniteNumber(value.timestamp) &&
    (value.pinTier === undefined || isRouterTier(value.pinTier)) &&
    (value.modeOverride === undefined || isRouterMode(value.modeOverride)) &&
    (value.layout === undefined || validLayout(value.layout)) &&
    (value.pinByProfile === undefined ||
      isMap(value.pinByProfile, isRouterTier)) &&
    (value.thinkingByProfile === undefined ||
      isMap(
        value.thinkingByProfile,
        (tiers) =>
          isObjectRecord(tiers) &&
          Object.entries(tiers).every(
            ([tier, level]) => isRouterTier(tier) && isThinkingLevel(level),
          ),
      )) &&
    (value.lastDecision === undefined || isDecision(value.lastDecision)) &&
    (value.debugHistory === undefined ||
      (Array.isArray(value.debugHistory) &&
        value.debugHistory.every(isDecision))) &&
    (value.lastNonRouterModel === undefined ||
      isModelRef(value.lastNonRouterModel)) &&
    (value.accumulatedCost === undefined ||
      (isFiniteNumber(value.accumulatedCost) && value.accumulatedCost >= 0)) &&
    ['debugEnabled', 'widgetEnabled'].every(
      (key) => value[key] === undefined || typeof value[key] === 'boolean',
    )
  );
};

const snapshotContextMetrics = (
  value: unknown,
): ClassifierContextMetrics | undefined => {
  if (!isObjectRecord(value)) return undefined;
  const result: ClassifierContextMetrics = {
    currentRequestTokens: 0,
    historyTokens: 0,
    toolTokens: 0,
    historyTurns: 0,
    toolResults: 0,
    truncatedBlocks: 0,
  };
  for (const key of Object.keys(result) as (keyof ClassifierContextMetrics)[]) {
    const number = value[key];
    if (!isFiniteNumber(number) || !Number.isSafeInteger(number) || number < 0)
      return undefined;
    result[key] = number;
  }
  return result;
};

const snapshotClassification = (
  value: unknown,
): ClassifierDiagnostics | undefined => {
  if (!isObjectRecord(value)) return undefined;
  const outcome = CLASSIFIER_OUTCOMES.find((entry) => entry === value.outcome);
  if (!outcome || !isAmount(value.latencyMs)) return undefined;
  const result: ClassifierDiagnostics = { outcome, latencyMs: value.latencyMs };
  const context = snapshotContextMetrics(value.context);
  if (context) result.context = context;
  if (isClassifierRequestId(value.requestId))
    result.requestId = value.requestId;
  if (typeof value.model === 'string' && isModelRef(value.model))
    result.model = value.model;
  if (isAmount(value.costUsd)) result.costUsd = value.costUsd;
  if (isRouterTier(value.choice) || value.choice === 'uncertain')
    result.choice = value.choice;
  if (isRouterTier(value.selectedTier))
    result.selectedTier = value.selectedTier;
  const basis = CLASSIFIER_SELECTION_BASES.find(
    (entry) => entry === value.selectionBasis,
  );
  if (basis) result.selectionBasis = basis;
  for (const key of [
    'confidence',
    'probability',
    'routeProbability',
    'threshold',
    'probabilityThreshold',
  ] as const) {
    const number = value[key];
    if (isFiniteNumber(number) && number >= 0 && number <= 1)
      result[key] = number;
  }
  if (isRouterActivity(value.activity) || value.activity === 'uncertain')
    result.activity = value.activity;
  if (
    isFiniteNumber(value.activityConfidence) &&
    value.activityConfidence >= 0 &&
    value.activityConfidence <= 1
  )
    result.activityConfidence = value.activityConfidence;
  if (
    value.activityOutcome === 'selected' ||
    value.activityOutcome === 'uncertain' ||
    value.activityOutcome === 'invalid-response'
  )
    result.activityOutcome = value.activityOutcome;
  const phase = ROUTER_PHASES.find((entry) => entry === value.phase);
  if (phase || value.phase === 'uncertain') result.phase = phase ?? 'uncertain';
  if (
    isFiniteNumber(value.phaseConfidence) &&
    value.phaseConfidence >= 0 &&
    value.phaseConfidence <= 1
  )
    result.phaseConfidence = value.phaseConfidence;
  if (
    value.phaseOutcome === 'selected' ||
    value.phaseOutcome === 'uncertain' ||
    value.phaseOutcome === 'invalid-response'
  )
    result.phaseOutcome = value.phaseOutcome;
  const phaseIssue = CLASSIFIER_RESPONSE_ISSUES.find(
    (entry) => entry === value.phaseResponseIssue,
  );
  if (phaseIssue) result.phaseResponseIssue = phaseIssue;
  const activityIssue = CLASSIFIER_RESPONSE_ISSUES.find(
    (entry) => entry === value.activityResponseIssue,
  );
  if (activityIssue) result.activityResponseIssue = activityIssue;
  const issue = CLASSIFIER_RESPONSE_ISSUES.find(
    (entry) => entry === value.responseIssue,
  );
  if (issue) result.responseIssue = issue;
  for (const key of [
    'startedAt',
    'timeoutMs',
    'candidateCount',
    'estimatedInputTokens',
    'actualInputTokens',
    'actualOutputTokens',
    'httpStatus',
    'attempts',
  ] as const) {
    const number = value[key];
    if (isFiniteNumber(number) && Number.isSafeInteger(number) && number >= 0)
      result[key] = number;
  }
  return result;
};

const snapshotGeneration = (
  value: unknown,
  targetModelId: string,
): GenerationDiagnostics | undefined => {
  if (!isObjectRecord(value)) return undefined;
  const transition = GENERATION_TRANSITIONS.find(
    (entry) => entry === value.transition,
  );
  if (!transition || typeof value.contextTruncated !== 'boolean')
    return undefined;
  const result: GenerationDiagnostics = {
    transition,
    contextTruncated: value.contextTruncated,
    attempts: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  for (const key of [
    'attempts',
    'inputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
  ] as const) {
    const number = value[key];
    if (!isFiniteNumber(number) || !Number.isSafeInteger(number) || number < 0)
      return undefined;
    result[key] = number;
  }
  if (
    result.attempts === 0 ||
    !Number.isSafeInteger(
      result.inputTokens + result.cacheReadTokens + result.cacheWriteTokens,
    )
  )
    return undefined;
  if (isAmount(value.reportedCostUsd))
    result.reportedCostUsd = value.reportedCostUsd;
  if (typeof value.quotaHeld === 'boolean') result.quotaHeld = value.quotaHeld;
  if (typeof value.effortOverride === 'boolean')
    result.effortOverride = value.effortOverride;
  if (isBilling(value.billing)) result.billing = value.billing;
  if (
    result.reportedCostUsd !== undefined &&
    value.costSource === 'pi-usage-estimate'
  )
    result.costSource = value.costSource;
  // Keep the delegated target and Pi total, never the provider's response ID.
  if (
    value.modelMismatch === true ||
    (value.reportedModel !== undefined && value.reportedModel !== targetModelId)
  ) {
    result.modelMismatch = true;
    return result;
  }
  if (isThinkingLevel(value.delegatedThinking))
    result.delegatedThinking = value.delegatedThinking;
  if (isThinkingLevel(value.messageThinking))
    result.messageThinking = value.messageThinking;
  if (
    result.attempts === 1 &&
    result.delegatedThinking !== undefined &&
    isAmount(value.generationDurationMs)
  )
    result.generationDurationMs = value.generationDurationMs;
  const shadow = value.shadow;
  if (
    isObjectRecord(shadow) &&
    typeof shadow.previousModel === 'string' &&
    isModelRef(shadow.previousModel)
  ) {
    const copy: CacheCostShadow = {
      previousModel: shadow.previousModel,
      stayAllReadUsd: 0,
      stayAllNewUsd: 0,
      switchAllReadUsd: 0,
      switchAllNewUsd: 0,
    };
    for (const key of [
      'stayAllReadUsd',
      'stayAllNewUsd',
      'switchAllReadUsd',
      'switchAllNewUsd',
    ] as const) {
      const number = shadow[key];
      if (!isFiniteNumber(number) || number < 0) return result;
      copy[key] = number;
    }
    if (transition === 'model-switch' && !result.contextTruncated)
      result.shadow = copy;
  }
  return result;
};

// Copy only the decision contract, never incidental runtime properties.
const snapshotRecommendation = (
  value: unknown,
): RouteRecommendation | undefined =>
  isRouteRecommendation(value)
    ? {
        tier: value.tier,
        model: value.model,
        thinking: value.thinking,
        ...(isRouterActivity(value.activity)
          ? { activity: value.activity }
          : {}),
      }
    : undefined;

const snapshotSwitchCost = (
  value: unknown,
): SwitchCostDiagnostic | undefined => {
  if (!isSwitchCost(value)) return undefined;
  return {
    reason: value.reason,
    horizonRequests: value.horizonRequests,
    ...(isFiniteNumber(value.stayUsd) ? { stayUsd: value.stayUsd } : {}),
    ...(isFiniteNumber(value.switchUsd) ? { switchUsd: value.switchUsd } : {}),
    ...(isFiniteNumber(value.rebuildUsd)
      ? { rebuildUsd: value.rebuildUsd }
      : {}),
    ...(isFiniteNumber(value.steadyDeltaUsd)
      ? { steadyDeltaUsd: value.steadyDeltaUsd }
      : {}),
    ...(isFiniteNumber(value.incrementalUsd)
      ? { incrementalUsd: value.incrementalUsd }
      : {}),
    confidenceOverride: value.confidenceOverride,
  };
};

const snapshotPromptControl = (
  value: unknown,
): RoutingDecision['promptControl'] => {
  if (!isObjectRecord(value)) return undefined;
  const keyword = PROMPT_KEYWORDS.find((entry) => entry === value.keyword);
  const outcome = PROMPT_CONTROL_OUTCOMES.find(
    (entry) => entry === value.outcome,
  );
  if (!keyword || !outcome) return;
  const source = value.source;
  return {
    keyword,
    outcome,
    ...((source === 'queue' &&
      (keyword === 'morethink' || keyword === 'lessthink')) ||
    source === 'keyword-over-queue'
      ? { source }
      : {}),
  };
};

const snapshotDecisionFields = (
  decision: RoutingDecision,
): RoutingDecision => ({
  promptControl: snapshotPromptControl(decision.promptControl),
  reviewOnly: decision.reviewOnly === true ? true : undefined,
  adviceSource: ADVICE_SOURCES.find(
    (source) => source === decision.adviceSource,
  ),
  activity: isRouterActivity(decision.activity) ? decision.activity : undefined,
  routeCell: isRouterActivity(decision.routeCell)
    ? decision.routeCell
    : undefined,
  profile: decision.profile,
  tier: decision.tier,
  targetProvider: decision.targetProvider,
  targetModelId: decision.targetModelId,
  targetLabel: decision.targetLabel,
  reasonCode: isRoutingReasonCode(decision.reasonCode)
    ? decision.reasonCode
    : 'legacy',
  escalatedFrom: isRouterTier(decision.escalatedFrom)
    ? decision.escalatedFrom
    : undefined,
  mode: isRouterMode(decision.mode) ? decision.mode : undefined,
  modeSource: MODE_SOURCES.find((source) => source === decision.modeSource),
  modeLever: MODE_LEVERS.find((lever) => lever === decision.modeLever),
  costRecovery: decision.costRecovery === true ? true : undefined,
  modeSourceTier: isRouterTier(decision.modeSourceTier)
    ? decision.modeSourceTier
    : undefined,
  routingLatencyMs:
    isFiniteNumber(decision.routingLatencyMs) && decision.routingLatencyMs >= 0
      ? decision.routingLatencyMs
      : undefined,
  errorClass:
    decision.errorClass === 'advisor-unavailable' ||
    decision.errorClass === 'deadline'
      ? decision.errorClass
      : undefined,
  advisor: isAdvisorOutcome(decision.advisor) ? decision.advisor : undefined,
  bypassReason: isBypassReason(decision.bypassReason)
    ? decision.bypassReason
    : undefined,
  classification: snapshotClassification(decision.classification),
  generation: decision.reviewOnly
    ? undefined
    : snapshotGeneration(decision.generation, decision.targetModelId),
  proposedRoute: snapshotRecommendation(decision.proposedRoute),
  switchCost: snapshotSwitchCost(decision.switchCost),
  reuse:
    decision.reuse === 'same-turn' ||
    decision.reuse === 'shared' ||
    decision.reuse === 'continuation'
      ? decision.reuse
      : undefined,
  thinking: decision.thinking,
  timestamp: decision.timestamp,
  isClassifier: decision.isClassifier,
  isFallback: decision.isFallback,
  isBudgetForced: decision.isBudgetForced,
  isGenerationFailed: decision.isGenerationFailed,
});

export const snapshotDecision = (
  decision: RoutingDecision,
): RoutingDecision => {
  const snapshot = snapshotDecisionFields(decision);
  snapshot.observation = decisionObservation(decision, snapshot.generation);
  return snapshot;
};

export const buildPersistedState = ({
  routerEnabled,
  selectedProfile,
  pinnedTierByProfile,
  thinkingByProfile,
  debugEnabled,
  widgetEnabled,
  layout,
  debugHistory,
  lastDecision,
  lastNonRouterModel,
  accumulatedCost,
  modeOverride,
}: PersistedStateInput): RouterPersistedState => {
  const pinByProfile: RouterPinByProfile = {};
  for (const [profile, tier] of Object.entries(pinnedTierByProfile)) {
    if (tier) pinByProfile[profile] = tier;
  }
  return structuredClone({
    enabled: routerEnabled,
    selectedProfile: selectedProfile ?? '',
    ...(selectedProfile &&
    Object.hasOwn(pinnedTierByProfile, selectedProfile) &&
    pinnedTierByProfile[selectedProfile]
      ? { pinTier: pinnedTierByProfile[selectedProfile] }
      : {}),
    pinByProfile,
    thinkingByProfile: { ...thinkingByProfile },
    ...(modeOverride ? { modeOverride } : {}),
    debugEnabled,
    widgetEnabled,
    ...(layout && Object.keys(layout).length ? { layout } : {}),
    debugHistory: debugHistory.slice(-MAX_DEBUG_HISTORY).map(snapshotDecision),
    lastDecision: lastDecision ? snapshotDecision(lastDecision) : undefined,
    lastNonRouterModel,
    accumulatedCost,
    timestamp: Date.now(),
  });
};
