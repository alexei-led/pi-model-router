import { lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import {
  activityPresetFor,
  isOpenAIDefaultLadder,
  openaiModePreference,
  presetActivityDeclarations,
} from './activity-presets';
import {
  DEFAULT_CLASSIFIER_CONTEXT,
  DEFAULT_CLASSIFIER_TIMEOUT_MS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  MAX_CLASSIFIER_CONTEXT_TURNS,
  MAX_CLASSIFIER_RETRIES,
  MAX_CLASSIFIER_STATE_TOKENS,
} from './constants';
import {
  isObjectRecord,
  isRouterActivity,
  isRouterMode,
  isRouterTier,
  isThinkingLevel,
  parseCanonicalModelRef,
} from './domain';
import { isEvidenceDate } from './evidence/capability';
import { reconcileModelAliases } from './model-metadata';
import type {
  AdvisorConfig,
  AdvisorProfileConfig,
  AutoUse,
  CachePolicy,
  CapabilityEvidence,
  CapabilityScore,
  ClassifierContextConfig,
  ConfigLoadResult,
  ModelDefinition,
  ParsedConfigFile,
  RawRouterConfig,
  RoutedTierConfig,
  RouterActivity,
  RouterConfig,
  RouterMode,
  RouterProfile,
  RouterSwitchPolicy,
  RouterTier,
} from './types';
import {
  PANEL_LAYOUTS,
  ROUTER_ACTIVITIES,
  ROUTER_MODES,
  ROUTER_TIERS,
  STRIP_PLACEMENTS,
} from './types';

type WithReadFailure<T> = T & { failed?: true };

const missingPath = (error: unknown) =>
  isObjectRecord(error) && error.code === 'ENOENT';

const configPathAbsent = (path: string) => {
  try {
    // ENOENT can mean any component is a dangling symlink. Find the nearest
    // existing entry and verify that a parent resolves to a directory.
    for (let candidate = path; ; candidate = dirname(candidate)) {
      const entry = lstatSync(candidate, { throwIfNoEntry: false });
      if (entry) {
        const resolved = entry.isSymbolicLink()
          ? statSync(candidate, { throwIfNoEntry: false })
          : entry;
        return candidate !== path && resolved?.isDirectory() === true;
      }
      if (dirname(candidate) === candidate) return false;
    }
  } catch {
    return false;
  }
};

export const parseConfigFile = (
  path: string,
): WithReadFailure<ParsedConfigFile> => {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (error) {
    if (missingPath(error) && configPathAbsent(path))
      return { config: {}, warnings: [] };
    return {
      config: {},
      failed: true,
      warnings: [`Could not read router config at ${path}.`],
    };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObjectRecord(parsed)) {
      return {
        config: {},
        failed: true,
        warnings: [`Ignored router config at ${path}: expected a JSON object.`],
      };
    }
    return { config: parsed, warnings: [] };
  } catch {
    // JSON parse errors can include source snippets containing credentials.
    return {
      config: {},
      failed: true,
      warnings: [`Failed to parse router config at ${path}.`],
    };
  }
};

/**
 * Resolve a model reference: if it matches a key in the models map,
 * return the canonical ref and definition; otherwise treat it as a
 * canonical "provider/model" ref.
 */
export const resolveModelRef = (
  ref: string,
  models: Record<string, ModelDefinition> | undefined,
): { canonicalRef: string; definition?: ModelDefinition } => {
  const definition =
    models && Object.hasOwn(models, ref) ? models[ref] : undefined;
  if (definition) {
    return { canonicalRef: definition.model, definition };
  }
  return { canonicalRef: ref };
};

const mergeRouteDeclaration = (base: unknown, override: unknown): unknown => {
  const merged = mergeRawValue(base, override);
  if (
    !isObjectRecord(base) ||
    !isObjectRecord(override) ||
    !isObjectRecord(merged)
  )
    return merged;
  const previous = base.modeRoutes;
  const next = override.modeRoutes;
  if (!isObjectRecord(previous) || !isObjectRecord(next)) return merged;
  const modes = { ...previous, ...next };
  for (const mode of ROUTER_MODES)
    if (Object.hasOwn(next, mode))
      modes[mode] = mergeRawValue(previous[mode], next[mode]);
  return { ...merged, modeRoutes: modes };
};

const mergeActivities = (base: unknown, override: unknown): unknown => {
  if (override === undefined) return base;
  if (!isObjectRecord(base) || !isObjectRecord(override)) return override;
  const merged = { ...base };
  for (const activity of ROUTER_ACTIVITIES) {
    const previous = base[activity];
    const next = override[activity];
    merged[activity] =
      isObjectRecord(previous) && isObjectRecord(next)
        ? Object.fromEntries(
            ROUTER_TIERS.map((tier) => [
              tier,
              mergeRouteDeclaration(previous[tier], next[tier]),
            ]),
          )
        : mergeRawValue(previous, next);
  }
  return merged;
};

const mergeRawValue = (existing: unknown, next: unknown): unknown => {
  if (next === undefined) return existing;
  if (isObjectRecord(existing) && isObjectRecord(next)) {
    return { ...existing, ...next };
  }
  return next;
};

export const mergeConfig = (
  base: RawRouterConfig,
  override: RawRouterConfig,
  warnings: string[] = [],
): RawRouterConfig => {
  const baseProfiles = isObjectRecord(base.profiles) ? base.profiles : {};
  const overrideProfiles = isObjectRecord(override.profiles)
    ? override.profiles
    : {};
  const mergedProfiles: Record<string, unknown> = { ...baseProfiles };
  for (const [name, profile] of Object.entries(overrideProfiles)) {
    if (name === '__proto__') continue;
    if (!isObjectRecord(profile)) {
      if (profile !== undefined) {
        warnings.push(
          Object.hasOwn(baseProfiles, name)
            ? `Ignored invalid override for profile "${name}": expected an object. Keeping base profile.`
            : `Ignored invalid override for profile "${name}": expected an object.`,
        );
      }
      continue;
    }
    warnUnknownProfileKeys(name, profile, warnings);
    const existing = isObjectRecord(mergedProfiles[name])
      ? mergedProfiles[name]
      : {};
    mergedProfiles[name] = {
      engine: mergeRawValue(existing.engine, profile.engine),
      coldCreditCapUsd: mergeRawValue(
        existing.coldCreditCapUsd,
        profile.coldCreditCapUsd,
      ),
      mode: mergeRawValue(existing.mode, profile.mode),
      effortPolicy: mergeRawValue(existing.effortPolicy, profile.effortPolicy),
      switchPolicy: mergeRawValue(existing.switchPolicy, profile.switchPolicy),
      notificationTypes: mergeRawValue(
        existing.notificationTypes,
        profile.notificationTypes,
      ),
      activities: mergeActivities(existing.activities, profile.activities),
      activityPreset: mergeRawValue(
        existing.activityPreset,
        profile.activityPreset,
      ),
      baselineTier: mergeRawValue(existing.baselineTier, profile.baselineTier),
      high: mergeRouteDeclaration(existing.high, profile.high),
      medium: mergeRouteDeclaration(existing.medium, profile.medium),
      low: mergeRouteDeclaration(existing.low, profile.low),
      micro: mergeRouteDeclaration(existing.micro, profile.micro),
      advisor: mergeRawValue(existing.advisor, profile.advisor),
    };
  }

  const baseModels = isObjectRecord(base.models) ? base.models : {};
  const overrideModels = isObjectRecord(override.models) ? override.models : {};
  const mergedModels = { ...baseModels, ...overrideModels };

  const mergedAdvisor = mergeRawValue(base.advisor, override.advisor);
  const advisor = isObjectRecord(mergedAdvisor)
    ? {
        ...mergedAdvisor,
        context: mergeRawValue(
          isObjectRecord(base.advisor) ? base.advisor.context : undefined,
          isObjectRecord(override.advisor)
            ? override.advisor.context
            : undefined,
        ),
      }
    : mergedAdvisor;
  return {
    activityRouting: override.activityRouting ?? base.activityRouting,
    mode: override.mode ?? base.mode,
    modes: override.modes ?? base.modes,
    switchPolicy: mergeRawValue(base.switchPolicy, override.switchPolicy),
    ui: mergeRawValue(base.ui, override.ui),
    advisor,
    debug: override.debug ?? base.debug,
    phaseBias: override.phaseBias ?? base.phaseBias,
    maxSessionBudget: override.maxSessionBudget ?? base.maxSessionBudget,
    rules: override.rules ?? base.rules,
    profiles: mergedProfiles,
    models: Object.keys(mergedModels).length > 0 ? mergedModels : undefined,
  };
};

const bounded = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= min &&
  value <= max;

const boundedInteger = (value: unknown, min: number, max: number): boolean =>
  bounded(value, min, max) && Number.isSafeInteger(value);

const isCachePolicy = (value: unknown): value is CachePolicy =>
  isObjectRecord(value) &&
  Object.keys(value).every((key) =>
    ['mode', 'lifetimeMs', 'lookbackRequests'].includes(key),
  ) &&
  (value.mode === 'explicit' ||
    value.mode === 'automatic' ||
    value.mode === 'disabled' ||
    value.mode === 'unknown') &&
  (value.lifetimeMs === undefined ||
    boundedInteger(value.lifetimeMs, 1, 365 * 86_400_000)) &&
  (value.lookbackRequests === undefined ||
    boundedInteger(value.lookbackRequests, 0, 10_000));

const isCapabilityScore = (value: unknown): value is CapabilityScore =>
  bounded(value, 0, 3) ||
  (isObjectRecord(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(
      ([activity, score]) =>
        (activity === 'default' || isRouterActivity(activity)) &&
        bounded(score, 0, 3),
    ));

const isCapabilityEvidence = (value: unknown): value is CapabilityEvidence =>
  isObjectRecord(value) &&
  Object.keys(value).every((key) =>
    ['score', 'outputScale', 'source', 'date', 'confidence'].includes(key),
  ) &&
  isCapabilityScore(value.score) &&
  (value.outputScale === undefined ||
    (bounded(value.outputScale, 0, 100) && value.outputScale > 0)) &&
  (value.source === 'user' ||
    value.source === 'local' ||
    value.source === 'benchmark') &&
  isEvidenceDate(value.date) &&
  bounded(value.confidence, 0, 1);

const normalizeMetadataMap = <K extends string, V>(
  raw: unknown,
  keyValid: (key: string) => key is K,
  valueValid: (value: unknown) => value is V,
  field: string,
  warnings: string[],
): Partial<Record<K, V>> | undefined => {
  if (raw === undefined) return undefined;
  const result: Partial<Record<K, V>> = {};
  let invalid = !isObjectRecord(raw);
  if (isObjectRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (keyValid(key) && valueValid(value)) result[key] = value;
      else invalid = true;
    }
  }
  if (invalid) warnings.push(`Ignored invalid model ${field} entries.`);
  return Object.keys(result).length ? result : undefined;
};

const MODEL_KEYS = [
  'model',
  'quotaGroup',
  'effortCacheSharing',
  'contextWindow',
  'maxTokens',
  'reasoning',
  'thinkingLevels',
  'cache',
  'billing',
  'requiresOwnHistory',
  'autoUse',
  'capability',
  'evidence',
];

const normalizeModelMetadata = (
  entry: Record<string, unknown>,
  warnings: string[],
): Partial<ModelDefinition> => {
  if (Object.keys(entry).some((key) => !MODEL_KEYS.includes(key)))
    warnings.push('Ignored unknown model definition keys.');
  const metadata: Partial<ModelDefinition> = {};
  if (entry.cache !== undefined) {
    if (isCachePolicy(entry.cache)) metadata.cache = entry.cache;
    else warnings.push('Ignored invalid model cache policy.');
  }
  if (entry.billing !== undefined) {
    if (
      entry.billing === 'plan' ||
      entry.billing === 'credits' ||
      entry.billing === 'unknown'
    )
      metadata.billing = entry.billing;
    else warnings.push('Ignored invalid model billing.');
  }
  if (entry.requiresOwnHistory !== undefined) {
    if (typeof entry.requiresOwnHistory === 'boolean')
      metadata.requiresOwnHistory = entry.requiresOwnHistory;
    else warnings.push('Ignored invalid model requiresOwnHistory.');
  }
  const autoUse = normalizeMetadataMap(
    entry.autoUse,
    isRouterMode,
    (value): value is AutoUse =>
      value === 'normal' || value === 'recovery-only' || value === 'excluded',
    'autoUse',
    warnings,
  );
  const capability = normalizeMetadataMap(
    entry.capability,
    isThinkingLevel,
    isCapabilityScore,
    'capability',
    warnings,
  );
  const evidence = normalizeMetadataMap(
    entry.evidence,
    isThinkingLevel,
    isCapabilityEvidence,
    'evidence',
    warnings,
  );
  return {
    ...metadata,
    ...(autoUse ? { autoUse } : {}),
    ...(capability ? { capability } : {}),
    ...(evidence ? { evidence } : {}),
  };
};

/**
 * Validate and normalize the models map from config.
 */
export const normalizeModelsMap = (
  raw: unknown,
  warnings: string[],
): Record<string, ModelDefinition> => {
  const result: Record<string, ModelDefinition> = {};
  if (!raw || !isObjectRecord(raw)) return result;

  for (const [alias, entry] of Object.entries(raw)) {
    if (alias === '__proto__') continue;
    if (!isObjectRecord(entry)) {
      warnings.push(
        `Ignored invalid model definition "${alias}": expected an object.`,
      );
      continue;
    }

    let model = typeof entry.model === 'string' ? entry.model.trim() : '';
    if (!model) {
      warnings.push(
        `Model definition "${alias}" is missing the "model" field. Skipped.`,
      );
      continue;
    }

    try {
      const { provider, modelId } = parseCanonicalModelRef(model);
      model = `${provider}/${modelId}`;
    } catch {
      warnings.push(
        `Model definition "${alias}" has an invalid model reference. Skipped.`,
      );
      continue;
    }

    const contextWindow =
      typeof entry.contextWindow === 'number' &&
      Number.isFinite(entry.contextWindow) &&
      entry.contextWindow > 0
        ? entry.contextWindow
        : undefined;
    if (entry.contextWindow !== undefined && !contextWindow) {
      warnings.push(
        `Model definition "${alias}" has invalid contextWindow. Ignored.`,
      );
    }

    const maxTokens =
      typeof entry.maxTokens === 'number' &&
      Number.isFinite(entry.maxTokens) &&
      entry.maxTokens > 0
        ? entry.maxTokens
        : undefined;
    if (entry.maxTokens !== undefined && !maxTokens) {
      warnings.push(
        `Model definition "${alias}" has invalid maxTokens. Ignored.`,
      );
    }

    const reasoning =
      typeof entry.reasoning === 'boolean' ? entry.reasoning : undefined;
    const effortCacheSharing =
      entry.effortCacheSharing === 'shared' ||
      entry.effortCacheSharing === 'separate' ||
      entry.effortCacheSharing === 'unknown'
        ? entry.effortCacheSharing
        : undefined;
    if (
      entry.effortCacheSharing !== undefined &&
      effortCacheSharing === undefined
    )
      warnings.push(
        `Model definition "${alias}" has invalid effortCacheSharing. Ignored.`,
      );

    let thinkingLevels: ThinkingLevel[] | undefined;
    if (Array.isArray(entry.thinkingLevels)) {
      thinkingLevels = entry.thinkingLevels.filter((l): l is ThinkingLevel =>
        isThinkingLevel(l),
      );
      if (thinkingLevels.length === 0) thinkingLevels = undefined;
    }

    const quotaGroup =
      typeof entry.quotaGroup === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(entry.quotaGroup)
        ? entry.quotaGroup
        : undefined;
    if (entry.quotaGroup !== undefined && quotaGroup === undefined)
      warnings.push(
        'Ignored invalid model quotaGroup. Use a short name with letters, digits, dots, underscores or hyphens.',
      );

    result[alias] = {
      model,
      ...normalizeModelMetadata(entry, warnings),
      ...(quotaGroup ? { quotaGroup } : {}),
      effortCacheSharing,
      contextWindow,
      maxTokens,
      reasoning,
      thinkingLevels,
    };
  }

  reconcileModelAliases(result, warnings);
  return result;
};

export const normalizeTierConfig = (
  value: unknown,
  profileName: string,
  tier: RouterTier,
  warnings: string[],
  models?: Record<string, ModelDefinition>,
  canonicalTarget?: string,
): RoutedTierConfig | undefined => {
  if (!isObjectRecord(value)) {
    return undefined;
  }

  const rawModel = typeof value.model === 'string' ? value.model.trim() : '';

  if (!rawModel) {
    warnings.push(
      `Profile "${profileName}" ${tier} tier is missing a model. Tier disabled.`,
    );
    return undefined;
  }

  let resolved = resolveModelRef(rawModel, models);
  // Built-in identities are canonical. Explicit fallback aliases still resolve below.
  if (canonicalTarget && resolved.canonicalRef !== canonicalTarget)
    resolved = { canonicalRef: canonicalTarget };
  const aliasDefinition = resolved.definition;
  let parsedModel: string;
  try {
    const { provider, modelId } = parseCanonicalModelRef(resolved.canonicalRef);
    parsedModel = `${provider}/${modelId}`;
  } catch {
    warnings.push(
      `Profile "${profileName}" ${tier} tier has an invalid model reference. Tier disabled.`,
    );
    return undefined;
  }

  const tierReasoning =
    typeof value.reasoning === 'boolean' ? value.reasoning : undefined;
  const effectiveReasoning = tierReasoning ?? aliasDefinition?.reasoning;
  const defaultThinking =
    tier === 'micro' || effectiveReasoning === false ? 'off' : 'medium';
  const thinking = isThinkingLevel(value.thinking)
    ? value.thinking
    : defaultThinking;
  if (value.thinking !== undefined && !isThinkingLevel(value.thinking)) {
    warnings.push(
      `Profile "${profileName}" ${tier} tier has invalid thinking level. Defaulting to ${defaultThinking}.`,
    );
  }
  // Only micro, or a declared non-reasoning model, may skip thinking.
  if (
    tier !== 'micro' &&
    effectiveReasoning !== false &&
    (value.thinking === 'off' || value.thinking === 'minimal')
  ) {
    warnings.push(
      `Profile "${profileName}" ${tier} tier sets thinking ${value.thinking}; tiers at low and above need thinking. Tier disabled.`,
    );
    return undefined;
  }

  let fallbacks: string[] | undefined;
  const resolvedFallbacks: ModelDefinition[] = [];
  if (Array.isArray(value.fallbacks)) {
    fallbacks = [];
    for (const f of value.fallbacks) {
      if (typeof f === 'string') {
        const resolvedFallback = resolveModelRef(f, models);
        try {
          const { provider, modelId } = parseCanonicalModelRef(
            resolvedFallback.canonicalRef,
          );
          const model = `${provider}/${modelId}`;
          fallbacks.push(model);
          resolvedFallbacks.push({ ...resolvedFallback.definition, model });
        } catch {
          warnings.push(
            `Invalid fallback model in profile "${profileName}" ${tier} tier. Ignored.`,
          );
        }
      } else {
        warnings.push(
          `Profile "${profileName}" ${tier} tier has a non-string fallback entry. Ignored.`,
        );
      }
    }
  } else if (value.fallbacks !== undefined) {
    warnings.push(
      `Profile "${profileName}" ${tier} tier has invalid fallbacks; expected an array. Ignored.`,
    );
  }

  // Keep tier/alias declarations distinct from the downstream display default.
  const tierContextWindow =
    typeof value.contextWindow === 'number' &&
    Number.isFinite(value.contextWindow) &&
    value.contextWindow > 0
      ? value.contextWindow
      : undefined;
  if (value.contextWindow !== undefined && tierContextWindow === undefined)
    warnings.push(
      `Profile "${profileName}" tier "${tier}" has invalid contextWindow. Ignored.`,
    );
  const resolvedContextWindow =
    tierContextWindow ?? aliasDefinition?.contextWindow;

  // As with the window, an absent output limit is not a declared default.
  const tierMaxTokens =
    typeof value.maxTokens === 'number' &&
    Number.isFinite(value.maxTokens) &&
    value.maxTokens > 0
      ? value.maxTokens
      : undefined;
  if (value.maxTokens !== undefined && tierMaxTokens === undefined)
    warnings.push(
      `Profile "${profileName}" tier "${tier}" has invalid maxTokens. Ignored.`,
    );
  const resolvedMaxTokens = tierMaxTokens ?? aliasDefinition?.maxTokens;

  // Tier declarations take precedence after invalid levels are removed.
  let tierThinkingLevels: ThinkingLevel[] | undefined;
  if (Array.isArray(value.thinkingLevels)) {
    tierThinkingLevels = value.thinkingLevels.filter((l): l is ThinkingLevel =>
      isThinkingLevel(l),
    );
    if (tierThinkingLevels.length === 0) tierThinkingLevels = undefined;
  }

  const explicitThinkingLevels =
    tierThinkingLevels ?? aliasDefinition?.thinkingLevels;
  return {
    model: parsedModel,
    thinkingExplicit: isThinkingLevel(value.thinking),
    thinking,
    fallbacks,
    resolvedFallbacks,
    contextWindow: tierContextWindow,
    maxTokens: tierMaxTokens,
    reasoning: effectiveReasoning,
    thinkingLevels: explicitThinkingLevels,
    resolvedContextWindow,
    resolvedMaxTokens,
  };
};

const withUserModeRoutes = (
  config: RoutedTierConfig | undefined,
  value: unknown,
  name: string,
  tier: RouterTier,
  warnings: string[],
  models: Record<string, ModelDefinition>,
): RoutedTierConfig | undefined => {
  if (!config || !isObjectRecord(value) || value.modeRoutes === undefined)
    return config;
  if (!isObjectRecord(value.modeRoutes)) {
    warnings.push(
      `Profile "${name}" ${tier} modeRoutes must be an object. Ignored.`,
    );
    return config;
  }
  const routes: NonNullable<RoutedTierConfig['modeRoutes']> = {};
  for (const [mode, target] of Object.entries(value.modeRoutes)) {
    if (mode !== 'cost' && mode !== 'quality') {
      warnings.push(
        `Profile "${name}" ${tier} has an invalid mode route. Ignored.`,
      );
      continue;
    }
    if (target === null) continue;
    if (!isObjectRecord(target)) {
      warnings.push(
        `Profile "${name}" ${tier} ${mode} mode route must be an object. Ignored.`,
      );
      continue;
    }
    const route = normalizeTierConfig(
      target,
      `${name}/${mode}`,
      tier,
      warnings,
      models,
    );
    if (route) routes[mode] = route;
  }
  return Object.keys(routes).length
    ? { ...config, modeRoutes: routes }
    : config;
};

// File-layer merging can leave undefined placeholders. They are absent, not preset opt-outs.
const declaredFields = (
  record: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined),
  );

const presetModelReference = (
  target: string,
  generic: { model?: unknown },
  models: Record<string, ModelDefinition>,
): string => {
  if (
    typeof generic.model === 'string' &&
    resolveModelRef(generic.model, models).canonicalRef === target
  )
    return generic.model;
  const aliases = Object.entries(models).filter(
    ([, definition]) => definition.model === target,
  );
  return aliases.length === 1 ? (aliases[0]?.[0] ?? target) : target;
};

/** Normalize each preferred target independently; capabilities never travel across models. */
const withBuiltinModes = (
  config: RoutedTierConfig,
  rawFallbacks: unknown,
  tier: RouterTier,
  models: Record<string, ModelDefinition>,
  activity?: RouterActivity,
): RoutedTierConfig => {
  const { provider } = parseCanonicalModelRef(config.model);
  const builtinModes: NonNullable<RoutedTierConfig['builtinModes']> = {};
  for (const mode of ['cost', 'quality'] as const) {
    const pair = openaiModePreference(tier, mode, activity);
    if (!pair) continue;
    const target = `${provider}/${pair[0]}`;
    const inherited = target === config.model ? config : {};
    const preferred = normalizeTierConfig(
      {
        ...inherited,
        model: presetModelReference(target, config, models),
        thinking: pair[1],
        fallbacks: rawFallbacks,
      },
      'builtin-mode',
      tier,
      // Generated identities/efforts are valid; source cells already reported invalid fallbacks.
      [],
      models,
      target,
    );
    if (preferred) builtinModes[mode] = preferred;
  }
  return Object.keys(builtinModes).length
    ? { ...config, builtinModes }
    : config;
};

const activityModeRoutes = (
  config: RoutedTierConfig,
  isExplicit: boolean,
  openaiDefaults: boolean,
  merged: Record<string, unknown>,
  name: string,
  tier: RouterTier,
  warnings: string[],
  models: Record<string, ModelDefinition>,
  activity: RouterActivity,
): RoutedTierConfig => {
  if (isExplicit)
    return (
      withUserModeRoutes(config, merged, name, tier, warnings, models) ?? config
    );
  return openaiDefaults
    ? withBuiltinModes(config, merged.fallbacks, tier, models, activity)
    : config;
};

/** Merge raw declarations, not another target's alias-derived capability metadata. */
const normalizeActivities = (
  raw: unknown,
  generic: Record<string, unknown>,
  profileName: string,
  warnings: string[],
  models: Record<string, ModelDefinition>,
  defaults?: unknown,
  openaiDefaults = false,
): RouterProfile['activities'] => {
  const explicit = raw;
  // Existing sparse user cells keep their original generic inheritance contract.
  // Only absent cells receive presets; file layers still merge field by field.
  if (raw === undefined) raw = defaults;
  else if (isObjectRecord(raw) && isObjectRecord(defaults)) {
    const explicitRecord = raw;
    const presetRecord = defaults;
    const combined = { ...presetRecord, ...declaredFields(explicitRecord) };
    for (const activity of ROUTER_ACTIVITIES) {
      const base = presetRecord[activity];
      const next = explicitRecord[activity];
      if (isObjectRecord(base) && isObjectRecord(next))
        combined[activity] = { ...base, ...declaredFields(next) };
    }
    raw = combined;
  }
  if (raw === undefined) return undefined;
  if (!isObjectRecord(raw)) {
    warnings.push(
      `Profile "${profileName}" activities must be an object. Ignored.`,
    );
    return undefined;
  }
  if (
    Object.keys(raw).some(
      (key) => !ROUTER_ACTIVITIES.some((activity) => activity === key),
    )
  )
    warnings.push(
      `Profile "${profileName}" has unknown activity keys. Ignored.`,
    );
  const activities: NonNullable<RouterProfile['activities']> = {};
  for (const activity of ROUTER_ACTIVITIES) {
    const overrides = raw[activity];
    if (overrides === undefined) continue;
    if (!isObjectRecord(overrides)) {
      warnings.push(
        `Profile "${profileName}" activity ${activity} must be an object. Ignored.`,
      );
      continue;
    }
    if (Object.keys(overrides).some((key) => !isRouterTier(key)))
      warnings.push(
        `Profile "${profileName}" activity ${activity} has unknown tier keys. Ignored.`,
      );
    const tiers: Partial<Record<RouterTier, RoutedTierConfig>> = {};
    for (const tier of ROUTER_TIERS) {
      const override = overrides[tier];
      if (override === undefined || override === null) continue;
      if (!isObjectRecord(override)) {
        warnings.push(
          `Profile "${profileName}" activity ${activity} ${tier} must be an object. Ignored.`,
        );
        continue;
      }
      const explicitActivity = isObjectRecord(explicit)
        ? explicit[activity]
        : undefined;
      const isExplicit =
        isObjectRecord(explicitActivity) &&
        explicitActivity[tier] !== undefined;
      const genericTier = isObjectRecord(generic[tier]) ? generic[tier] : {};
      const genericRef =
        typeof genericTier.model === 'string'
          ? resolveModelRef(genericTier.model, models).canonicalRef
          : undefined;
      const changesTarget = !isExplicit && genericRef !== override.model;
      // A built-in model change must not carry another model's capability ceiling.
      // Generation fallbacks are explicit operator intent; preserve their order.
      const inherited = changesTarget
        ? { fallbacks: genericTier.fallbacks }
        : genericTier;
      const builtinTarget =
        !isExplicit && typeof override.model === 'string'
          ? override.model
          : undefined;
      const modelRef = builtinTarget
        ? presetModelReference(builtinTarget, genericTier, models)
        : undefined;
      const declaration = mergeRouteDeclaration(inherited, override);
      const merged: Record<string, unknown> = {
        ...(isObjectRecord(declaration) ? declaration : {}),
        ...(modelRef ? { model: modelRef } : {}),
      };
      const config = normalizeTierConfig(
        merged,
        `${profileName}/${activity}`,
        tier,
        warnings,
        models,
        builtinTarget,
      );
      if (config)
        tiers[tier] = {
          ...activityModeRoutes(
            config,
            isExplicit,
            openaiDefaults,
            merged,
            `${profileName}/${activity}`,
            tier,
            warnings,
            models,
            activity,
          ),
          ...(!isExplicit ? { activitySource: 'builtin' as const } : {}),
        };
    }
    if (Object.keys(tiers).length) activities[activity] = tiers;
  }
  return Object.keys(activities).length ? activities : undefined;
};

// Node turns larger setTimeout delays into 1 ms rather than waiting longer.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export const DEFAULT_ADVISOR_CONFIG = {
  timeoutMs: DEFAULT_CLASSIFIER_TIMEOUT_MS,
  reviewEveryRequests: 4,
  confidenceThreshold: 0.65,
  probabilityThreshold: 0.6,
  maxStateTokens: 3000,
  maxRetries: 1,
} as const;

export const normalizeClassifierRef = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length > 512) return undefined;
  try {
    const { provider, modelId } = parseCanonicalModelRef(value.trim());
    if (provider === 'router') return undefined;
    return `${provider}/${modelId}`;
  } catch {
    return undefined;
  }
};

const normalizeClassifierContext = (
  raw: unknown,
): ClassifierContextConfig | undefined => {
  if (raw === undefined) return { ...DEFAULT_CLASSIFIER_CONTEXT };
  if (
    !isObjectRecord(raw) ||
    Object.keys(raw).some(
      (key) => !Object.hasOwn(DEFAULT_CLASSIFIER_CONTEXT, key),
    )
  )
    return undefined;
  const context = { ...DEFAULT_CLASSIFIER_CONTEXT, ...raw };
  if (
    typeof context.previousTurns !== 'number' ||
    !Number.isSafeInteger(context.previousTurns) ||
    context.previousTurns < 0 ||
    context.previousTurns > MAX_CLASSIFIER_CONTEXT_TURNS ||
    typeof context.maxHistoryTokens !== 'number' ||
    !Number.isInteger(context.maxHistoryTokens) ||
    context.maxHistoryTokens < 0 ||
    context.maxHistoryTokens > MAX_CLASSIFIER_STATE_TOKENS ||
    typeof context.maxToolTokens !== 'number' ||
    !Number.isInteger(context.maxToolTokens) ||
    context.maxToolTokens < 0 ||
    context.maxToolTokens > MAX_CLASSIFIER_STATE_TOKENS ||
    typeof context.currentLoopMessages !== 'number' ||
    !Number.isSafeInteger(context.currentLoopMessages) ||
    context.currentLoopMessages < 0 ||
    context.currentLoopMessages > MAX_CLASSIFIER_CONTEXT_TURNS * 2 ||
    !['none', 'last', 'last-error', 'recent'].includes(context.toolResults)
  )
    return undefined;
  return context;
};

export const normalizeAdvisorConfig = (
  raw: unknown,
  warnings: string[],
): AdvisorConfig | undefined => {
  if (raw === undefined) return undefined;
  const invalid = (): undefined => {
    warnings.push(
      'Ignored invalid advisor configuration. Configure a Pi classifier reference; credentials and endpoints belong to Pi.',
    );
    return undefined;
  };
  const allowed = [
    'enabled',
    'model',
    'timeoutMs',
    'reviewEveryRequests',
    'confidenceThreshold',
    'probabilityThreshold',
    'maxStateTokens',
    'context',
    'maxRetries',
    'temperature',
  ];
  if (
    !isObjectRecord(raw) ||
    Object.keys(raw).some((key) => !allowed.includes(key))
  )
    return invalid();
  const value: Record<string, unknown> = { ...DEFAULT_ADVISOR_CONFIG, ...raw };
  const model = normalizeClassifierRef(value.model);
  const context = normalizeClassifierContext(value.context);
  if (
    !model ||
    !context ||
    (value.enabled !== undefined && typeof value.enabled !== 'boolean') ||
    typeof value.timeoutMs !== 'number' ||
    !Number.isFinite(value.timeoutMs) ||
    value.timeoutMs <= 0 ||
    value.timeoutMs > MAX_TIMER_DELAY_MS ||
    typeof value.reviewEveryRequests !== 'number' ||
    !Number.isSafeInteger(value.reviewEveryRequests) ||
    value.reviewEveryRequests < 0 ||
    value.reviewEveryRequests > 1000 ||
    typeof value.confidenceThreshold !== 'number' ||
    !Number.isFinite(value.confidenceThreshold) ||
    value.confidenceThreshold < 0 ||
    value.confidenceThreshold > 1 ||
    typeof value.probabilityThreshold !== 'number' ||
    !Number.isFinite(value.probabilityThreshold) ||
    value.probabilityThreshold <= 0 ||
    value.probabilityThreshold > 1 ||
    typeof value.maxStateTokens !== 'number' ||
    !Number.isInteger(value.maxStateTokens) ||
    value.maxStateTokens < 1 ||
    value.maxStateTokens > MAX_CLASSIFIER_STATE_TOKENS ||
    typeof value.maxRetries !== 'number' ||
    !Number.isSafeInteger(value.maxRetries) ||
    value.maxRetries < 0 ||
    value.maxRetries > MAX_CLASSIFIER_RETRIES ||
    (value.temperature !== undefined &&
      (typeof value.temperature !== 'number' ||
        !Number.isFinite(value.temperature) ||
        value.temperature <= 0))
  )
    return invalid();
  return {
    enabled: value.enabled === true,
    model,
    timeoutMs: value.timeoutMs,
    reviewEveryRequests: value.reviewEveryRequests,
    confidenceThreshold: value.confidenceThreshold,
    probabilityThreshold: value.probabilityThreshold,
    maxStateTokens: value.maxStateTokens,
    context,
    maxRetries: value.maxRetries,
    ...(typeof value.temperature === 'number'
      ? { temperature: value.temperature }
      : {}),
  };
};

/** Profile tuning cannot select a classifier, enable it or grant consent. */
export const advisorForProfile = (
  advisor: AdvisorConfig | undefined,
  profile: AdvisorProfileConfig | undefined,
): AdvisorConfig | undefined =>
  advisor
    ? {
        ...advisor,
        ...(profile?.confidenceThreshold !== undefined
          ? { confidenceThreshold: profile.confidenceThreshold }
          : {}),
        ...(profile?.probabilityThreshold !== undefined
          ? { probabilityThreshold: profile.probabilityThreshold }
          : {}),
      }
    : undefined;

const profileThresholdsValid = (raw: Record<string, unknown>): boolean =>
  ['confidenceThreshold', 'probabilityThreshold'].every(
    (key) =>
      raw[key] === undefined ||
      (typeof raw[key] === 'number' &&
        Number.isFinite(raw[key]) &&
        raw[key] <= 1 &&
        (key === 'probabilityThreshold' ? raw[key] > 0 : raw[key] >= 0)),
  );

const PROJECT_KEYS = ['profiles', 'activityRouting', 'ui', 'mode'];
const PROJECT_PROFILE_KEYS = [
  'high',
  'medium',
  'low',
  'micro',
  'activities',
  'baselineTier',
];
const PROFILE_KEYS = [
  ...PROJECT_PROFILE_KEYS,
  'mode',
  'activityPreset',
  'advisor',
  'engine',
  'coldCreditCapUsd',
  'switchPolicy',
  'effortPolicy',
  'notificationTypes',
];

const warnUnknownProfileKeys = (
  name: string,
  profile: Record<string, unknown>,
  warnings: string[],
): void => {
  if (Object.keys(profile).some((key) => !PROFILE_KEYS.includes(key)))
    warnings.push(
      `Ignored unknown keys in profile ${JSON.stringify(name)}. The installed router may be older than the config file.`,
    );
};

/**
 * A repository controls its project file, so it may only choose among routes,
 * display and mode. Model aliases, policy, budget, debug and classifier settings
 * stay user-owned: alias metadata such as `effortCacheSharing` changes switch cost.
 */
export const projectRouterConfig = (
  raw: object,
  warnings: string[],
): RawRouterConfig => {
  let advisorFound = false;
  let otherFound = false;
  const keep = (
    record: object,
    allowed: readonly string[],
  ): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(record).filter(([key]) => {
        if (allowed.includes(key)) return true;
        if (key === 'advisor') advisorFound = true;
        else otherFound = true;
        return false;
      }),
    );
  const project = keep(raw, PROJECT_KEYS);
  if (isObjectRecord(project.profiles))
    project.profiles = Object.fromEntries(
      Object.entries(project.profiles).map(([name, profile]) => [
        name,
        isObjectRecord(profile) ? keep(profile, PROJECT_PROFILE_KEYS) : profile,
      ]),
    );
  if (advisorFound)
    warnings.push(
      'Ignored project advisor settings: classifier selection, tuning and profile approvals belong only in user config.',
    );
  if (otherFound)
    warnings.push(
      'Ignored project router settings: a project file may set only routes, display and mode.',
    );
  return project;
};

/** Untuned starting points; replay data should tune them. */
export const DEFAULT_MODES: Readonly<
  Record<RouterMode, { policy: Partial<RouterSwitchPolicy> }>
> = {
  cost: { policy: { costSensitivity: 0.8, escalationHoldTurns: 1 } },
  balanced: { policy: {} },
  quality: { policy: { costSensitivity: 0.2, escalationHoldTurns: 4 } },
};

const normalizeModes = (
  raw: unknown,
  warnings: string[],
): Record<RouterMode, { policy: Partial<RouterSwitchPolicy> }> => {
  const defaults = (): Record<
    RouterMode,
    { policy: Partial<RouterSwitchPolicy> }
  > => structuredClone(DEFAULT_MODES);
  if (raw === undefined) return defaults();
  const result = defaults();
  const valid =
    isObjectRecord(raw) &&
    Object.entries(raw).every(([name, entry]) => {
      if (
        !isRouterMode(name) ||
        !isObjectRecord(entry) ||
        Object.keys(entry).some((key) => key !== 'policy') ||
        !isObjectRecord(entry.policy)
      )
        return false;
      const patch = normalizePolicyPatch(entry.policy);
      if (!patch) return false;
      result[name] = { policy: { ...result[name].policy, ...patch } };
      return true;
    });
  if (valid) return result;
  warnings.push('Invalid modes; using built-in mode policies.');
  return defaults();
};

export const DEFAULT_SWITCH_POLICY: Readonly<RouterSwitchPolicy> = {
  horizonRequests: 5,
  costSensitivity: 0.5,
  strongAdviceConfidence: 0.9,
  escalationHoldTurns: 2,
};

const policyValidators: Record<
  keyof RouterSwitchPolicy,
  (value: unknown) => boolean
> = {
  horizonRequests: (value) => boundedInteger(value, 1, 20),
  costSensitivity: (value) => bounded(value, 0, 1),
  strongAdviceConfidence: (value) => bounded(value, 0, 1),
  escalationHoldTurns: (value) => boundedInteger(value, 0, 20),
  stability: (value) => typeof value === 'boolean',
  minDwellRequests: (value) => boundedInteger(value, 0, 1000),
  upgradeVotes: (value) => boundedInteger(value, 1, 100),
  downgradeVotes: (value) => boundedInteger(value, 1, 100),
  downgradeMass: (value) => bounded(value, 0, 1),
  returnRule: (value) =>
    value === 'off' || value === 'shadow' || value === 'apply',
};

// Patches never fill in missing values: explicit zero/false must beat lower layers.
const normalizePolicyPatch = (
  raw: unknown,
): Partial<RouterSwitchPolicy> | undefined => {
  if (!isObjectRecord(raw)) return undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (
      !Object.hasOwn(policyValidators, key) ||
      (value !== undefined &&
        !policyValidators[key as keyof RouterSwitchPolicy](value))
    )
      return undefined;
  }
  return declaredFields(raw);
};

const normalizeSwitchPolicy = (
  raw: unknown,
  warnings: string[],
): RouterSwitchPolicy => {
  const patch = normalizePolicyPatch(raw);
  if (raw !== undefined && !patch)
    warnings.push('Invalid switchPolicy; using defaults.');
  return { ...DEFAULT_SWITCH_POLICY, ...patch };
};

const normalizeProfileActivities = (
  profileRecord: Record<string, unknown>,
  generic: RouterProfile,
  name: string,
  warnings: string[],
  normalizedModels: Record<string, ModelDefinition>,
): Pick<
  RouterProfile,
  'activities' | 'activityResets' | 'activityPreset' | 'activityPresetFamily'
> => {
  const activityPreset =
    profileRecord.activityPreset === undefined ||
    profileRecord.activityPreset === 'auto'
      ? 'auto'
      : 'off';
  if (
    profileRecord.activityPreset !== undefined &&
    profileRecord.activityPreset !== 'auto' &&
    profileRecord.activityPreset !== 'off'
  )
    warnings.push(
      `Profile "${name}" activityPreset must be auto or off. Using off.`,
    );
  const preset =
    activityPreset === 'auto' ? activityPresetFor(generic) : undefined;
  const activities = normalizeActivities(
    profileRecord.activities,
    profileRecord,
    name,
    warnings,
    normalizedModels,
    preset
      ? presetActivityDeclarations(generic, preset.family, preset.provider)
      : undefined,
    preset?.family === 'openai',
  );

  const rawActivities = profileRecord.activities;
  const activityResets = Object.fromEntries(
    ROUTER_ACTIVITIES.flatMap((activity) => {
      const cell = isObjectRecord(rawActivities)
        ? rawActivities[activity]
        : undefined;
      const tiers = isObjectRecord(cell)
        ? ROUTER_TIERS.filter((tier) => cell[tier] === null)
        : [];
      return tiers.length ? [[activity, tiers]] : [];
    }),
  );
  return {
    activityPreset,
    ...(Object.keys(activityResets).length ? { activityResets } : {}),
    ...(preset ? { activityPresetFamily: preset.family } : {}),
    ...(activities ? { activities } : {}),
  };
};

const withGenericBuiltinModes = (
  profile: RouterProfile,
  raw: Record<string, unknown>,
  models: Record<string, ModelDefinition>,
): RouterProfile => {
  if (
    profile.activityPresetFamily !== 'openai' ||
    !isOpenAIDefaultLadder(profile)
  )
    return profile;
  const result = { ...profile };
  for (const tier of ROUTER_TIERS) {
    const route = profile[tier];
    const rawTier = raw[tier];
    if (route)
      result[tier] = withBuiltinModes(
        route,
        isObjectRecord(rawTier) ? rawTier.fallbacks : undefined,
        tier,
        models,
      );
  }
  return result;
};

const normalizeProfileAdvisor = (
  raw: unknown,
  warnings: string[],
): RouterProfile['advisor'] => {
  let advisor: RouterProfile['advisor'];
  if (raw !== undefined) {
    const rawApproval = raw;
    if (
      isObjectRecord(rawApproval) &&
      Array.isArray(rawApproval.models) &&
      Object.keys(rawApproval).every((key) =>
        ['models', 'confidenceThreshold', 'probabilityThreshold'].includes(key),
      ) &&
      profileThresholdsValid(rawApproval) &&
      rawApproval.models.every(
        (ref) => normalizeClassifierRef(ref) !== undefined,
      )
    ) {
      advisor = {
        ...(typeof rawApproval.confidenceThreshold === 'number'
          ? { confidenceThreshold: rawApproval.confidenceThreshold }
          : {}),
        ...(typeof rawApproval.probabilityThreshold === 'number'
          ? { probabilityThreshold: rawApproval.probabilityThreshold }
          : {}),
        models: [
          ...new Set(
            rawApproval.models.map(
              (ref) => normalizeClassifierRef(ref) as string,
            ),
          ),
        ],
      };
    } else
      warnings.push(
        'Ignored invalid profile advisor approval or tuning. Use exact advisor.models references and valid probability thresholds.',
      );
  }
  return advisor;
};

const normalizeProfilePolicy = (
  raw: Record<string, unknown>,
  warnings: string[],
): Pick<RouterProfile, 'engine' | 'coldCreditCapUsd' | 'switchPolicy'> => {
  const policy: Pick<
    RouterProfile,
    'engine' | 'coldCreditCapUsd' | 'switchPolicy'
  > = {};
  if (raw.engine !== undefined) {
    if (
      raw.engine === 'table' ||
      raw.engine === 'shadow' ||
      raw.engine === 'auto'
    )
      policy.engine = raw.engine;
    else
      warnings.push(
        'Ignored invalid profile engine. Use table, shadow or auto.',
      );
  }
  if (raw.coldCreditCapUsd !== undefined) {
    if (bounded(raw.coldCreditCapUsd, 0, 1_000_000))
      policy.coldCreditCapUsd = raw.coldCreditCapUsd;
    else warnings.push('Ignored invalid profile coldCreditCapUsd.');
  }
  if (raw.switchPolicy !== undefined) {
    const patch = normalizePolicyPatch(raw.switchPolicy);
    if (patch) policy.switchPolicy = patch;
    else warnings.push('Invalid switchPolicy; using defaults.');
  }
  return policy;
};

const normalizeEffortPolicy = (
  raw: unknown,
  name: string,
  warnings: string[],
): Pick<RouterProfile, 'effortPolicy'> => {
  if (raw === 'table') return { effortPolicy: raw };
  if (raw !== undefined)
    warnings.push(`Profile "${name}" effortPolicy must be table. Ignored.`);
  return {};
};

export const normalizeConfig = (raw: RawRouterConfig): ConfigLoadResult => {
  const warnings: string[] = [];

  // Normalize models map first so aliases are available during tier normalization
  const normalizedModels = normalizeModelsMap(raw.models, warnings);
  const hasModels = Object.keys(normalizedModels).length > 0;

  const normalizedProfiles: Record<string, RouterProfile> = {};

  for (const [name, profile] of Object.entries(
    isObjectRecord(raw.profiles) ? raw.profiles : {},
  )) {
    if (name === '__proto__') continue;
    if (!name || /\s/.test(name)) {
      warnings.push('Ignored router profile with an invalid name.');
      continue;
    }
    const profileRecord = isObjectRecord(profile) ? profile : {};
    warnUnknownProfileKeys(name, profileRecord, warnings);
    const high = withUserModeRoutes(
      normalizeTierConfig(
        profileRecord.high,
        name,
        'high',
        warnings,
        hasModels ? normalizedModels : undefined,
      ),
      profileRecord.high,
      name,
      'high',
      warnings,
      normalizedModels,
    );
    const medium = withUserModeRoutes(
      normalizeTierConfig(
        profileRecord.medium,
        name,
        'medium',
        warnings,
        hasModels ? normalizedModels : undefined,
      ),
      profileRecord.medium,
      name,
      'medium',
      warnings,
      normalizedModels,
    );
    const low = withUserModeRoutes(
      normalizeTierConfig(
        profileRecord.low,
        name,
        'low',
        warnings,
        hasModels ? normalizedModels : undefined,
      ),
      profileRecord.low,
      name,
      'low',
      warnings,
      normalizedModels,
    );

    const micro = withUserModeRoutes(
      normalizeTierConfig(
        profileRecord.micro,
        name,
        'micro',
        warnings,
        hasModels ? normalizedModels : undefined,
      ),
      profileRecord.micro,
      name,
      'micro',
      warnings,
      normalizedModels,
    );

    const activitySettings = normalizeProfileActivities(
      profileRecord,
      { high, medium, low, micro },
      name,
      warnings,
      normalizedModels,
    );
    const activities = activitySettings.activities;
    if (!high && !medium && !low && !micro && !activities) {
      warnings.push(`Profile "${name}" has no valid tiers. Skipped.`);
      continue;
    }

    let baselineTier: RouterTier | undefined;
    if (profileRecord.baselineTier !== undefined) {
      const candidate = profileRecord.baselineTier;
      const normalizedTier = isRouterTier(candidate)
        ? ({ high, medium, low, micro }[candidate] ??
          ROUTER_ACTIVITIES.find(
            (activity) => activities?.[activity]?.[candidate],
          ))
        : undefined;
      if (isRouterTier(candidate) && normalizedTier) {
        baselineTier = candidate;
      } else {
        warnings.push(
          `Profile "${name}" baselineTier must name a configured tier. Ignored.`,
        );
      }
    }

    const advisor = normalizeProfileAdvisor(profileRecord.advisor, warnings);
    if (profileRecord.mode !== undefined && !isRouterMode(profileRecord.mode))
      warnings.push(
        `Profile "${name}" mode must be cost, balanced or quality. Ignored.`,
      );
    const generic = withGenericBuiltinModes(
      { high, medium, low, micro, ...activitySettings },
      profileRecord,
      normalizedModels,
    );
    let notificationTypes: string[] | undefined;
    if (profileRecord.notificationTypes !== undefined) {
      if (
        Array.isArray(profileRecord.notificationTypes) &&
        profileRecord.notificationTypes.every(
          (type) =>
            typeof type === 'string' && type.length > 0 && type === type.trim(),
        )
      )
        notificationTypes = [
          ...new Set<string>(profileRecord.notificationTypes),
        ];
      else
        warnings.push(
          'Ignored invalid profile notificationTypes. Use exact native custom-message types.',
        );
    }
    normalizedProfiles[name] = {
      ...normalizeEffortPolicy(profileRecord.effortPolicy, name, warnings),
      ...normalizeProfilePolicy(profileRecord, warnings),
      ...(notificationTypes ? { notificationTypes } : {}),
      ...(isRouterMode(profileRecord.mode) ? { mode: profileRecord.mode } : {}),
      ...(baselineTier ? { baselineTier } : {}),
      ...generic,
      advisor,
    };
  }

  if (raw.phaseBias !== undefined)
    warnings.push('Deprecated router config field "phaseBias" ignored.');
  if (raw.rules !== undefined)
    warnings.push('Deprecated router config field "rules" ignored.');

  const maxSessionBudget =
    typeof raw.maxSessionBudget === 'number' &&
    Number.isFinite(raw.maxSessionBudget) &&
    raw.maxSessionBudget > 0
      ? raw.maxSessionBudget
      : undefined;
  if (raw.maxSessionBudget !== undefined && maxSessionBudget === undefined)
    warnings.push('Invalid maxSessionBudget. Ignored.');

  const effectiveSwitchPolicy = normalizeSwitchPolicy(
    raw.switchPolicy,
    warnings,
  );

  const ui = isObjectRecord(raw.ui) ? raw.ui : {};
  const placement = STRIP_PLACEMENTS.find((value) => value === ui.placement);
  const panel = PANEL_LAYOUTS.find((value) => value === ui.panel);
  if (ui.placement !== undefined && !placement)
    warnings.push('Invalid ui.placement; using below.');
  if (ui.panel !== undefined && !panel)
    warnings.push('Invalid ui.panel; using inline.');
  const statusLine = ui.statusLine;
  if (
    raw.ui !== undefined &&
    (!isObjectRecord(raw.ui) ||
      (statusLine !== undefined &&
        statusLine !== 'compact' &&
        statusLine !== 'detailed'))
  )
    warnings.push('Invalid ui.statusLine; using compact.');

  if (
    raw.activityRouting !== undefined &&
    raw.activityRouting !== 'on' &&
    raw.activityRouting !== 'off'
  )
    warnings.push('Invalid activityRouting; using on.');
  if (raw.mode !== undefined && !isRouterMode(raw.mode))
    warnings.push('Project mode must be cost, balanced or quality. Ignored.');
  return {
    config: {
      ...(isRouterMode(raw.mode) ? { projectMode: raw.mode } : {}),
      modes: normalizeModes(raw.modes, warnings),
      activityRouting: raw.activityRouting === 'off' ? 'off' : 'on',
      switchPolicy: effectiveSwitchPolicy,
      ui: {
        statusLine: statusLine === 'detailed' ? 'detailed' : 'compact',
        placement: placement ?? 'below',
        panel: panel ?? 'inline',
      },
      advisor: normalizeAdvisorConfig(raw.advisor, warnings),
      debug: typeof raw.debug === 'boolean' ? raw.debug : false,
      maxSessionBudget,
      profiles: normalizedProfiles,
      models: hasModels ? normalizedModels : undefined,
    },
    warnings,
  };
};

export const loadRouterConfig = (
  cwd: string,
): WithReadFailure<ConfigLoadResult> => {
  const globalPath = join(getAgentDir(), 'model-router.json');
  const projectPath = join(cwd, '.pi', 'model-router.json');
  const globalResult = parseConfigFile(globalPath);
  const projectResult = parseConfigFile(projectPath);
  const baseConfig: RawRouterConfig = { profiles: {} };
  const mergeWarnings: string[] = [];
  // Precedence is session > project > profile; a user-wide mode has no layer.
  const { mode: userMode, ...userConfig } = globalResult.config;
  if (userMode !== undefined)
    globalResult.warnings.push(
      'Ignored top-level mode in user config: set mode on each profile.',
    );
  const merged = mergeConfig(
    mergeConfig(baseConfig, userConfig, mergeWarnings),
    projectRouterConfig(projectResult.config, projectResult.warnings),
    mergeWarnings,
  );
  const normalized = normalizeConfig(merged);
  return {
    config: normalized.config,
    ...(globalResult.failed || projectResult.failed ? { failed: true } : {}),
    warnings: [
      ...globalResult.warnings,
      ...projectResult.warnings,
      ...mergeWarnings,
      ...normalized.warnings,
    ],
  };
};

export const profileNames = (config: RouterConfig): string[] => {
  return Object.keys(config.profiles).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
};

export const resolveProfileName = (
  config: RouterConfig,
  requested?: string,
): string | undefined => {
  if (requested && Object.hasOwn(config.profiles, requested)) {
    return requested;
  }
  return undefined;
};

/**
 * Resolve the effective context window for a specific tier at runtime,
 * incorporating the API model registry as the highest-priority source.
 *
 * Resolution chain: API > tier config > model alias > hardcoded default
 */
export const resolveContextWindow = (
  tier: RouterTier,
  profile: RouterProfile,
  modelRegistry: Pick<ExtensionContext['modelRegistry'], 'find'> | undefined,
): number => {
  const tierConfig = profile[tier];
  if (!tierConfig) return DEFAULT_CONTEXT_WINDOW;

  if (modelRegistry) {
    try {
      const { provider, modelId } = parseCanonicalModelRef(tierConfig.model);
      const registryModel = modelRegistry.find(provider, modelId);
      if (registryModel?.contextWindow) return registryModel.contextWindow;
    } catch {
      // Invalid refs cannot resolve live capabilities; retain normalized metadata.
    }
  }

  return tierConfig.resolvedContextWindow ?? DEFAULT_CONTEXT_WINDOW;
};

/**
 * Resolve the effective max tokens for a specific tier at runtime,
 * incorporating the API model registry as the highest-priority source.
 *
 * Resolution chain: API > tier config > model alias > hardcoded default
 */
export const resolveMaxTokens = (
  tier: RouterTier,
  profile: RouterProfile,
  modelRegistry: Pick<ExtensionContext['modelRegistry'], 'find'> | undefined,
): number => {
  const tierConfig = profile[tier];
  if (!tierConfig) return DEFAULT_MAX_TOKENS;

  if (modelRegistry) {
    try {
      const { provider, modelId } = parseCanonicalModelRef(tierConfig.model);
      const registryModel = modelRegistry.find(provider, modelId);
      if (registryModel?.maxTokens) return registryModel.maxTokens;
    } catch {
      // Invalid refs cannot resolve live capabilities; retain normalized metadata.
    }
  }

  return tierConfig.resolvedMaxTokens ?? DEFAULT_MAX_TOKENS;
};
