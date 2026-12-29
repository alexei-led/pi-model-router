import type { Api, Model } from '@earendil-works/pi-ai';
import { DEFAULT_SWITCH_POLICY } from './config';
import {
  type PriceCandidate,
  priceSwitch,
  type SwitchEstimate,
} from './economics/horizon';
import { isCost, isCount, requestPrice } from './economics/tariff';
import type {
  EffortCacheSharing,
  GenerationDiagnostics,
  RoutePair,
  RouterConfig,
  SwitchCostDiagnostic,
} from './types';

type SwitchModel = Model<Api>;

type CandidateFacts = Omit<PriceCandidate, 'model' | 'thinking'>;

export interface SwitchPolicyInput {
  /** Omit for legacy Table. Supply canonical, per-attempt metadata and live reuse together. */
  economics?: {
    current: CandidateFacts;
    proposed: CandidateFacts;
    prefixTokens?: number | undefined;
  };
  current: RoutePair;
  proposed: RoutePair;
  currentModel: SwitchModel;
  proposedModel: SwitchModel;
  config: RouterConfig;
  previousGeneration?: GenerationDiagnostics;
  contextTokens: number;
  outputTokens: number;
  adviceConfidence: number | undefined;
}

export interface SwitchPolicyResult {
  accepted: boolean;
  diagnostic: SwitchCostDiagnostic;
  estimate?: SwitchEstimate;
}

const effortCacheSharing = (
  config: RouterConfig,
  model: string,
): EffortCacheSharing => {
  const declarations = Object.values(config.models ?? {})
    .filter((definition) => definition.model === model)
    .map((definition) => definition.effortCacheSharing)
    .filter((value): value is EffortCacheSharing => value !== undefined);
  const unique = new Set(declarations);
  return unique.size === 1 ? (declarations[0] ?? 'unknown') : 'unknown';
};

const result = (
  accepted: boolean,
  reason: SwitchCostDiagnostic['reason'],
  horizonRequests: number,
  values: {
    stayUsd?: number | undefined;
    switchUsd?: number | undefined;
    rebuildUsd?: number | undefined;
    steadyDeltaUsd?: number | undefined;
    confidenceOverride?: boolean | undefined;
  } = {},
): SwitchPolicyResult => ({
  accepted,
  diagnostic: {
    reason,
    horizonRequests,
    ...(values.stayUsd !== undefined ? { stayUsd: values.stayUsd } : {}),
    ...(values.switchUsd !== undefined ? { switchUsd: values.switchUsd } : {}),
    ...(values.rebuildUsd !== undefined
      ? { rebuildUsd: values.rebuildUsd }
      : {}),
    ...(values.steadyDeltaUsd !== undefined
      ? { steadyDeltaUsd: values.steadyDeltaUsd }
      : {}),
    ...(values.stayUsd !== undefined && values.switchUsd !== undefined
      ? { incrementalUsd: values.switchUsd - values.stayUsd }
      : {}),
    confidenceOverride: values.confidenceOverride ?? false,
  },
});

const legacyCosts = (input: SwitchPolicyInput, horizon: number) => {
  const {
    currentModel,
    proposedModel,
    contextTokens: prompt,
    outputTokens: output,
    previousGeneration: observed,
  } = input;
  if (observed?.modelMismatch) return undefined;
  const observedInput = observed
    ? observed.inputTokens +
      observed.cacheReadTokens +
      observed.cacheWriteTokens
    : 0;
  const share =
    observed && observedInput > 0
      ? Math.min(
          1,
          (observed.cacheReadTokens + observed.cacheWriteTokens) /
            observedInput,
        )
      : 1;
  const read = Math.floor(prompt * share);
  const steady = (model: SwitchModel) =>
    requestPrice(model, prompt, output, 'unknown', read, read);
  const stay = steady(currentModel);
  const later = steady(proposedModel);
  const cold = requestPrice(
    proposedModel,
    prompt,
    output,
    'unknown',
    prompt,
    0,
  );
  if (stay === undefined || later === undefined || cold === undefined)
    return undefined;
  return {
    stayUsd: horizon * stay,
    switchUsd: cold + (horizon - 1) * later,
    rebuildUsd: Math.max(0, cold - later),
    steadyDeltaUsd: horizon * (later - stay),
  };
};

export const switchCostAllowance = (sensitivity: number): number =>
  1 + 2 * (1 - sensitivity);

/** Catalog estimates guide model switches; they are not cache-hit promises or billing. */
export const evaluateSwitch = (
  input: SwitchPolicyInput,
): SwitchPolicyResult => {
  const { current, proposed, currentModel, proposedModel, config, economics } =
    input;
  const policy = config.switchPolicy ?? DEFAULT_SWITCH_POLICY;
  const horizon = policy.horizonRequests;
  const sameModel =
    currentModel.provider === proposedModel.provider &&
    currentModel.id === proposedModel.id;
  const sameEffort = sameModel && current.thinking === proposed.thinking;
  if (sameEffort) return result(true, 'same-route', horizon);

  const effortOnly = sameModel;
  const sharing = effortOnly
    ? (economics?.current.effortCacheSharing ??
      effortCacheSharing(config, `${currentModel.provider}/${currentModel.id}`))
    : 'separate';
  if (effortOnly && sharing === 'shared')
    return result(true, 'effort-cache-shared', horizon, { rebuildUsd: 0 });
  if (effortOnly && sharing === 'unknown')
    return result(true, 'effort-cache-unknown', horizon);

  if (
    !input.contextTokens ||
    ![input.contextTokens, input.outputTokens].every(isCount)
  )
    return result(true, 'cost-unknown', horizon);
  const estimate =
    economics &&
    priceSwitch(
      { ...economics.current, model: currentModel, thinking: current.thinking },
      {
        ...economics.proposed,
        model: proposedModel,
        thinking: proposed.thinking,
      },
      {
        contextTokens: input.contextTokens,
        outputTokens: input.outputTokens,
        prefixTokens: economics.prefixTokens,
        horizonRequests: horizon,
      },
      policy.returnRule,
    );
  const costs = economics
    ? estimate && {
        stayUsd: estimate.stay.lowerUsd,
        switchUsd: estimate.appliedSwitchUsd,
        rebuildUsd: Math.max(
          0,
          estimate.move.firstUsd - estimate.move.laterUsd,
        ),
        steadyDeltaUsd: horizon * estimate.laterDeltaUsd,
      }
    : legacyCosts(input, horizon);
  if (!costs || !isCost(costs.stayUsd) || !isCost(costs.switchUsd))
    return result(true, 'cost-unknown', horizon);
  const confidenceOverride =
    input.adviceConfidence !== undefined &&
    input.adviceConfidence >= policy.strongAdviceConfidence;
  const allowance = switchCostAllowance(policy.costSensitivity);
  const accepted =
    confidenceOverride || costs.switchUsd <= costs.stayUsd * allowance;
  const reason = confidenceOverride
    ? 'strong-advice'
    : accepted
      ? 'within-policy'
      : 'cost-held';
  const decision = result(accepted, reason, horizon, {
    ...costs,
    confidenceOverride,
  });
  return estimate ? { ...decision, estimate } : decision;
};
