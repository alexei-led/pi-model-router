import {
  type Api,
  calculateCost,
  type Model,
  type ModelCostRates,
  type Usage,
} from '@earendil-works/pi-ai';
import type { CachePolicy } from '../types';

export type Counters = Pick<
  Usage,
  'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'cacheWrite1h'
>;
export const isCount = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0;
export const isCost = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0;

// Pi chooses the highest strictly exceeded threshold, including cached tokens.
const tariff = (
  model: Model<Api>,
  prompt: number,
): ModelCostRates | undefined => {
  if (!model.cost) return undefined;
  let rates: ModelCostRates = model.cost;
  let threshold = -1;
  for (const tier of model.cost.tiers ?? []) {
    if (prompt > tier.inputTokensAbove && tier.inputTokensAbove > threshold) {
      rates = tier;
      threshold = tier.inputTokensAbove;
    }
  }
  return rates;
};

/** Always price a scratch usage object: calculateCost writes into usage.cost. */
export const priceTokens = (
  model: Model<Api>,
  tokens: Counters,
  mode: CachePolicy['mode'] = 'unknown',
): number | undefined => {
  const { input, output, cacheRead, cacheWrite, cacheWrite1h = 0 } = tokens;
  const prompt = input + cacheRead + cacheWrite;
  const totalTokens = prompt + output;
  if (
    ![input, output, cacheRead, cacheWrite, cacheWrite1h, totalTokens].every(
      isCount,
    ) ||
    cacheWrite1h > cacheWrite
  )
    return undefined;
  const rates = tariff(model, prompt);
  if (!rates) return undefined;
  const read = mode === 'disabled' ? 0 : rates.cacheRead;
  const write =
    mode === 'disabled' || mode === 'automatic' ? 0 : rates.cacheWrite;
  if (
    ![rates.input, rates.output].every((rate) => isCost(rate) && rate > 0) ||
    !isCost(read) ||
    (read === 0 && (mode !== 'disabled' || cacheRead > 0)) ||
    !isCost(write) ||
    (write === 0 && cacheWrite > cacheWrite1h)
  )
    return undefined;
  // Ignore unused cache rates even if a live registry omitted them (NaN * 0).
  const cost = {
    input: rates.input,
    output: rates.output,
    cacheRead: read,
    cacheWrite: write,
  };
  const total = calculateCost(
    { ...model, cost },
    {
      input,
      output,
      cacheRead,
      cacheWrite,
      cacheWrite1h,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  ).total;
  return isCost(total) ? total : undefined;
};

/** New explicit prefix tokens are writes, never also ordinary input. */
export const requestPrice = (
  model: Model<Api>,
  prompt: number,
  output: number,
  mode: CachePolicy['mode'],
  prefix: number,
  cacheRead: number,
  oneHourWrites = false,
): number | undefined => {
  const rates = tariff(model, prompt);
  if (!rates) return undefined;
  const writes =
    mode === 'explicit' ||
    (mode === 'unknown' && (oneHourWrites || rates.cacheWrite > rates.input));
  const cacheWrite = writes ? prefix - cacheRead : 0;
  return priceTokens(
    model,
    {
      input: prompt - cacheRead - cacheWrite,
      cacheWrite,
      cacheWrite1h: oneHourWrites ? cacheWrite : 0,
      cacheRead,
      output,
    },
    mode,
  );
};
