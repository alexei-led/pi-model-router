import { isDeepStrictEqual } from 'node:util';
import type { Api } from '@earendil-works/pi-ai';
import { isObjectRecord, THINKING_LEVELS } from './domain';
import type { ModelDefinition, RoutedTierConfig, RouterConfig } from './types';
import { ROUTER_MODES } from './types';

/** Duplicate aliases must agree on facts. Only restrictions have a precedence. */
const sharedMetadata = (
  definitions: readonly ModelDefinition[],
  warnings?: string[],
): Partial<ModelDefinition> => {
  let conflict = false;
  const resolve = <const T>(
    read: (definition: ModelDefinition) => T | undefined,
    priority?: readonly T[],
  ): T | undefined => {
    const values = definitions.map(read).filter((value) => value !== undefined);
    const first = values[0];
    if (values.every((value) => isDeepStrictEqual(value, first))) return first;
    // Sparse declarations (activity scores, cache bounds) may complement one
    // another. Never combine two different facts for the same field.
    if (isObjectRecord(first)) {
      const merged = { ...first };
      for (const value of values) {
        if (
          !isObjectRecord(value) ||
          Object.entries(value).some(
            ([key, field]) =>
              Object.hasOwn(merged, key) &&
              !isDeepStrictEqual(merged[key], field),
          )
        ) {
          conflict = true;
          return undefined;
        }
        Object.assign(merged, value);
      }
      return merged;
    }
    conflict = true;
    return priority?.find((value) =>
      values.some((declared) => declared === value),
    );
  };

  const autoUse: ModelDefinition['autoUse'] = {};
  for (const mode of ROUTER_MODES) {
    const rule = resolve(
      (entry) => entry.autoUse?.[mode],
      ['excluded', 'recovery-only', 'normal'],
    );
    if (rule !== undefined) autoUse[mode] = rule;
  }
  const capability: ModelDefinition['capability'] = {};
  const evidence: ModelDefinition['evidence'] = {};
  for (const effort of THINKING_LEVELS) {
    const rating = resolve((entry) => entry.capability?.[effort]);
    if (rating !== undefined) capability[effort] = rating;
    const observation = resolve((entry) => entry.evidence?.[effort]);
    if (observation !== undefined) evidence[effort] = observation;
  }
  // A disputed group is not a single backend fact. Leave each validated
  // declaration intact so shared holds can cover every declared membership.
  const quotaGroup = resolve((entry) => entry.quotaGroup);
  const metadata: Partial<ModelDefinition> = {
    autoUse: Object.keys(autoUse).length ? autoUse : undefined,
    capability: Object.keys(capability).length ? capability : undefined,
    evidence: Object.keys(evidence).length ? evidence : undefined,
    billing: resolve((entry) => entry.billing, ['credits', 'unknown', 'plan']),
    requiresOwnHistory: resolve(
      (entry) => entry.requiresOwnHistory,
      [true, false],
    ),
    cache: resolve((entry) => entry.cache),
    effortCacheSharing: resolve((entry) => entry.effortCacheSharing),
    ...(quotaGroup ? { quotaGroup } : {}),
  };
  if (conflict)
    warnings?.push(
      'Conflicting model aliases. Kept restrictions and ignored disputed metadata.',
    );
  return metadata;
};

/** Apply backend policy to every alias without changing route-specific ceilings. */
export const reconcileModelAliases = (
  models: Record<string, ModelDefinition>,
  warnings: string[],
): void => {
  const groups = Map.groupBy(Object.values(models), (entry) => entry.model);
  for (const definitions of groups.values()) {
    if (definitions.length < 2) continue;
    const metadata = sharedMetadata(definitions, warnings);
    for (const definition of definitions) Object.assign(definition, metadata);
  }
};

/** A canonical physical identity must never be interpreted as another alias. */
export const canonicalModelIdentity = (
  config: RouterConfig,
  ref: string,
): string =>
  config.models && !ref.includes('/') && Object.hasOwn(config.models, ref)
    ? (config.models[ref]?.model ?? ref)
    : ref;

export const modelMetadata = (
  config: RouterConfig,
  ref: string,
): ModelDefinition | undefined => {
  const models = config.models;
  if (!models) return undefined;
  const model = canonicalModelIdentity(config, ref);
  const matches = Object.values(models).filter(
    (entry) => entry.model === model,
  );
  if (!model || matches.length < 2) return matches[0];
  return { model, ...sharedMetadata(matches) };
};

/** A virtual ID is opaque until Pi dispatches it and cannot prove isolated history. */
export const permitsOpaqueHistory = (config: RouterConfig, api: Api) =>
  api !== 'pi-virtual' ||
  !Object.values(config.models ?? {}).some((entry) => entry.requiresOwnHistory);

const capacity = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : undefined;

/** An unknown catalog value can use its own frozen declaration, not another attempt's. */
export const knownAttemptCapacity = (
  route: RoutedTierConfig | undefined,
  model: string,
  field: 'contextWindow' | 'maxTokens',
  live: number | undefined,
): number | undefined => {
  const value = capacity(live);
  if (value !== undefined) return value;
  if (route?.model === model)
    return (
      capacity(
        field === 'contextWindow'
          ? route.resolvedContextWindow
          : route.resolvedMaxTokens,
      ) ?? capacity(route[field])
    );
  const known = route?.resolvedFallbacks?.flatMap((fallback) => {
    const bound = capacity(fallback[field]);
    return fallback.model === model && bound !== undefined ? [bound] : [];
  });
  return known?.length ? Math.min(...known) : undefined;
};
