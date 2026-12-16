import type { Api, Model, Usage } from '@earendil-works/pi-ai';
import {
  type Counters,
  isCost,
  isCount,
  priceTokens,
  requestPrice,
} from './economics/tariff';
import type { CacheCostShadow, GenerationDiagnostics } from './types';

/** Catalog scenarios only. A zero/unknown tariff is not evidence of free generation. */
const compareCacheCosts = (
  previous: Model<Api>,
  target: Model<Api>,
  input: number,
  output: number,
): CacheCostShadow | undefined => {
  const scenario = (model: Model<Api>, read: number) =>
    requestPrice(model, input, output, 'unknown', input, read);
  const stayAllReadUsd = scenario(previous, input);
  const stayAllNewUsd = scenario(previous, 0);
  const switchAllReadUsd = scenario(target, input);
  const switchAllNewUsd = scenario(target, 0);
  if (
    stayAllReadUsd === undefined ||
    stayAllNewUsd === undefined ||
    switchAllReadUsd === undefined ||
    switchAllNewUsd === undefined
  )
    return undefined;
  return {
    previousModel: `${previous.provider}/${previous.id}`,
    stayAllReadUsd,
    stayAllNewUsd,
    switchAllReadUsd,
    switchAllNewUsd,
  };
};

/** Catalog cost of measured counters, not a replacement for Pi's usage total. */
export const repriceTokens = (
  model: Model<Api>,
  tokens: Counters,
): number | undefined => priceTokens(model, tokens);

export const observeGeneration = ({
  usage,
  target,
  previous,
  contextTruncated,
  attempts,
  reportedCostUsd,
}: {
  usage: Usage;
  target: Model<Api>;
  previous?: Model<Api> | undefined;
  contextTruncated: boolean;
  attempts: number;
  reportedCostUsd?: number | undefined;
}): GenerationDiagnostics | undefined => {
  const totalInput = usage.input + usage.cacheRead + usage.cacheWrite;
  if (
    ![
      usage.input,
      usage.output,
      usage.cacheRead,
      usage.cacheWrite,
      totalInput,
      attempts,
    ].every(isCount) ||
    attempts === 0
  )
    return undefined;
  const transition = !previous
    ? 'initial'
    : previous.provider === target.provider && previous.id === target.id
      ? 'same-model'
      : 'model-switch';
  return {
    transition,
    contextTruncated,
    attempts,
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    reportedCostUsd:
      isCost(reportedCostUsd) &&
      (reportedCostUsd > 0 || repriceTokens(target, usage) !== undefined)
        ? reportedCostUsd
        : undefined,
    // No TTL or prefix-equality evidence is available here. Never persist a warmth claim.
    shadow:
      previous && transition === 'model-switch' && !contextTruncated
        ? compareCacheCosts(previous, target, totalInput, usage.output)
        : undefined,
  };
};
