import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  type Api,
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { profileNames, resolveContextWindow, resolveMaxTokens } from './config';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } from './constants';
import { MAX_THINKING_LEVEL, parseCanonicalModelRef } from './domain';
import { knownAttemptCapacity, permitsOpaqueHistory } from './model-metadata';
import { createProviderHolds, type ProviderHolds } from './provider-failover';
import {
  type ProviderControls,
  startRouterProviderStream,
} from './provider-runtime';
import {
  createProviderTurnCache,
  type ProviderTurnCache,
} from './provider-turns';
import { buildRouteMatrix, routeThinking } from './routing';
import type {
  RoutePair,
  RouterConfig,
  RouterMode,
  RouterPinByProfile,
  RouterProfile,
  RouterRequestObservation,
  RouterThinkingByProfile,
  RoutingDecision,
} from './types';
import { ROUTER_MODES, ROUTER_TIERS } from './types';

const advertisedCapabilities = (
  profile: RouterProfile,
  config: RouterConfig,
  registry: ExtensionContext['modelRegistry'] | undefined,
) => {
  const activityRouting = config.activityRouting !== 'off';
  const models = new Map<string, Model<Api> | undefined>();
  const find = (provider: string, id: string) => {
    const ref = `${provider}/${id}`;
    if (!models.has(ref)) {
      let exact: Model<Api> | undefined;
      try {
        const found = registry?.find(provider, id);
        if (found?.provider === provider && found.id === id) exact = found;
      } catch {
        // Unavailable catalog entries do not contribute capacity.
      }
      models.set(ref, exact);
    }
    return models.get(ref);
  };
  const admit = (pair: RoutePair) => {
    const { provider, modelId } = parseCanonicalModelRef(pair.model);
    const target = find(provider, modelId);
    return !!target && permitsOpaqueHistory(config, target.api);
  };
  let live = false;
  let contextWindow = 0;
  let maxTokens = 0;
  let reasoning = false;
  const thinkingLevelMap: Record<string, string> = {};
  // A mode alternate contributes only if the actual mode selector admits its
  // primary. The plain matrix also covers the configured pin/override routes.
  // Context and transient request policy do not constrain the profile envelope.
  for (const image of [false, true]) {
    for (const mode of [undefined, ...ROUTER_MODES]) {
      const matrix = buildRouteMatrix(
        profile,
        find,
        image,
        0,
        undefined,
        activityRouting,
        undefined,
        { mode, budgetExceeded: false, admit },
      );
      for (const { config: route, attempts } of matrix.plans)
        for (const pair of attempts) {
          live = true;
          const { provider, modelId } = parseCanonicalModelRef(pair.model);
          const target = find(provider, modelId);
          const limit = (field: 'contextWindow' | 'maxTokens') =>
            knownAttemptCapacity(route, pair.model, field, target?.[field]) ??
            0;
          contextWindow = Math.max(contextWindow, limit('contextWindow'));
          maxTokens = Math.max(maxTokens, limit('maxTokens'));
          const effort = (thinking: ThinkingLevel) =>
            routeThinking(
              { ...pair, thinking },
              find,
              image,
              pair.declaredLevels ? [...pair.declaredLevels] : undefined,
              profile.effortPolicy,
            );
          const max = effort(MAX_THINKING_LEVEL);
          if (max && max !== 'off') reasoning = true;
          if (max === MAX_THINKING_LEVEL)
            thinkingLevelMap.max = MAX_THINKING_LEVEL;
          if (effort('xhigh') === 'xhigh') thinkingLevelMap.xhigh = 'xhigh';
        }
    }
  }
  // Keep startup placeholders selectable before Pi has a bound catalog (or
  // when every target is unavailable). This does not authorize generation.
  if (!live)
    for (const cell of [
      profile,
      ...(activityRouting ? Object.values(profile.activities ?? {}) : []),
    ])
      for (const tier of ROUTER_TIERS)
        if (cell[tier]) {
          contextWindow = Math.max(
            contextWindow,
            resolveContextWindow(tier, cell, undefined),
          );
          maxTokens = Math.max(
            maxTokens,
            resolveMaxTokens(tier, cell, undefined),
          );
        }
  return {
    contextWindow: contextWindow || DEFAULT_CONTEXT_WINDOW,
    maxTokens: maxTokens || DEFAULT_MAX_TOKENS,
    reasoning,
    ...(Object.keys(thinkingLevelMap).length ? { thinkingLevelMap } : {}),
  };
};

export const registerRouterProvider = (
  pi: ExtensionAPI,
  state: ProviderControls & {
    lastRegisteredModels: string;
    disposeProvider?: (() => void) | undefined;
    readonly requestEpoch?: number;
    readonly ownerSignal?: AbortSignal;
    readonly currentConfig: RouterConfig;
    readonly currentModelRegistry:
      | ExtensionContext['modelRegistry']
      | undefined;
    readonly lastExtensionContext: ExtensionContext | undefined;
    selectedProfile: string | undefined;
    routerEnabled: boolean;
    lastDecision: RoutingDecision | undefined;
    readonly thinkingByProfile: RouterThinkingByProfile;
    readonly pinnedTierByProfile: RouterPinByProfile;
    /** Session-only overrides; absence restores profile policy. */
    readonly modeOverride?: RouterMode | undefined;
    getActiveHolds?: ProviderHolds['activeHolds'] | undefined;
    resetProviderLearning?: (() => void) | undefined;
    onConfigReload?: ProviderTurnCache['resetAfterReload'] | undefined;
    onCompaction?: ProviderTurnCache['onCompaction'] | undefined;
    accumulatedCost: number;
    readonly registryTimeoutMs?: number;
  },
  actions: {
    persistState: () => void;
    recordDebugDecision: (decision: RoutingDecision) => void;
    updateStatus: (ctx: ExtensionContext) => void;
    syncPiThinkingLevel: (level: ThinkingLevel) => void;
    beginReplay?: () => ((decision: RoutingDecision) => void) | undefined;
    beginRequest?: (
      profile: string,
    ) => (event: RouterRequestObservation) => void;
  },
) => {
  const profileList = profileNames(state.currentConfig);
  const modelDefinitions = profileList.flatMap((name) => {
    const profile = state.currentConfig.profiles[name];
    if (!profile) return [];

    return [
      {
        id: name,
        name: `Router ${name}`,
        ...advertisedCapabilities(
          profile,
          state.currentConfig,
          state.currentModelRegistry,
        ),
        input: ['text', 'image'] satisfies ('text' | 'image')[],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ];
  });

  const modelsKey = JSON.stringify([state.requestEpoch, modelDefinitions]);
  if (state.lastRegisteredModels === modelsKey) return;

  state.disposeProvider?.();
  const turnCache = createProviderTurnCache();
  const holds = createProviderHolds();
  const registrationController = new AbortController();
  const registrationSignal = state.ownerSignal
    ? AbortSignal.any([state.ownerSignal, registrationController.signal])
    : registrationController.signal;
  registrationSignal.addEventListener('abort', turnCache.dispose, {
    once: true,
  });
  state.getActiveHolds = holds.activeHolds;
  state.onCompaction = turnCache.onCompaction;
  state.onConfigReload = (loaded) => {
    if (loaded) holds.clear();
    turnCache.resetAfterReload(loaded);
  };
  state.resetProviderLearning = () => {
    turnCache.learning.reset();
    turnCache.clearReviewsExcept(undefined);
  };
  state.disposeProvider = () => {
    registrationController.abort();
    registrationSignal.removeEventListener('abort', turnCache.dispose);
    turnCache.dispose();
  };
  const registrationEpoch = state.requestEpoch;
  pi.registerProvider('router', {
    baseUrl: 'router://local',
    apiKey: 'pi-model-router',
    api: 'router-local-api',
    models: modelDefinitions,
    streamSimple(
      model: Model<Api>,
      context: Context,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream {
      const stream = createAssistantMessageEventStream();
      let recordReplay: ((decision: RoutingDecision) => void) | undefined;
      try {
        if (!registrationSignal.aborted && !options?.signal?.aborted)
          recordReplay = actions.beginReplay?.();
      } catch {
        // A stale observation context must not interrupt generation.
      }
      startRouterProviderStream({
        recordReplay,
        registrationSignal,
        ...(registrationEpoch !== undefined ? { registrationEpoch } : {}),
        model,
        context,
        options: {
          ...options,
          ...(registrationSignal
            ? {
                signal: options?.signal
                  ? AbortSignal.any([registrationSignal, options.signal])
                  : registrationSignal,
              }
            : {}),
        },
        stream,
        state,
        cache: turnCache,
        holds,
        actions: {
          persistState: actions.persistState,
          recordDebugDecision: actions.recordDebugDecision,
          updateStatus: () => {
            if (state.lastExtensionContext)
              actions.updateStatus(state.lastExtensionContext);
          },
          syncPiThinkingLevel: actions.syncPiThinkingLevel,
          ...(actions.beginRequest
            ? { beginRequest: actions.beginRequest }
            : {}),
        },
      });
      return stream;
    },
  });

  state.lastRegisteredModels = modelsKey;
};
