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
import { createProviderHolds, type ProviderHolds } from './provider-failover';
import {
  type ProviderControls,
  startRouterProviderStream,
} from './provider-runtime';
import {
  createProviderTurnCache,
  type ProviderTurnCache,
} from './provider-turns';
import { availableRoutePairs } from './routing';
import type {
  RouterConfig,
  RouterMode,
  RouterPinByProfile,
  RouterRequestObservation,
  RouterThinkingByProfile,
  RoutingDecision,
} from './types';
import { ROUTER_TIERS } from './types';

const supportsReasoning = (
  profile: RouterConfig['profiles'][string],
  modelRegistry: ExtensionContext['modelRegistry'] | undefined,
): boolean => {
  if (!modelRegistry) return false;

  for (const tierConfig of ROUTER_TIERS.flatMap((tier) =>
    profile[tier] ? [profile[tier]] : [],
  )) {
    if (!tierConfig) continue;
    try {
      const { provider, modelId } = parseCanonicalModelRef(tierConfig.model);
      if (modelRegistry.find(provider, modelId)?.reasoning) return true;
    } catch (_error) {
      // ignore invalid model refs here; config normalization handles warnings
    }
  }
  return false;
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

    let maxContextWindow = 0;
    let maxOutputTokens = 0;
    const declaredCells = [
      profile,
      ...(state.currentConfig.activityRouting !== 'off'
        ? Object.values(profile.activities ?? {})
        : []),
    ];
    const cells = [
      ...declaredCells,
      ...declaredCells.flatMap((cell) =>
        ROUTER_TIERS.flatMap((tier) =>
          Object.values(cell[tier]?.modeRoutes ?? {}).map((route) => ({
            [tier]: route,
          })),
        ),
      ),
    ];
    for (const cell of cells)
      for (const tier of ROUTER_TIERS) {
        if (!cell[tier]) continue;
        const contextWindow = resolveContextWindow(
          tier,
          cell,
          state.currentModelRegistry,
        );
        const maxTokens = resolveMaxTokens(
          tier,
          cell,
          state.currentModelRegistry,
        );
        if (contextWindow > maxContextWindow) maxContextWindow = contextWindow;
        if (maxTokens > maxOutputTokens) maxOutputTokens = maxTokens;
      }

    const hasReasoning = cells.some((cell) =>
      supportsReasoning(cell, state.currentModelRegistry),
    );
    const registry = state.currentModelRegistry;
    const runsLevel = (level: ThinkingLevel): boolean =>
      cells.some((cell) =>
        [false, true].some((imageAttached) =>
          availableRoutePairs(
            { ...cell, effortPolicy: profile.effortPolicy },
            (provider, id) => registry?.find(provider, id),
            imageAttached,
            Object.fromEntries(ROUTER_TIERS.map((tier) => [tier, level])),
          ).some((pair) => pair.thinking === level),
        ),
      );
    let thinkingLevelMap: Record<string, string> | undefined;
    if (hasReasoning) {
      const map: Record<string, string> = {};
      if (runsLevel('xhigh')) map.xhigh = 'xhigh';
      if (runsLevel(MAX_THINKING_LEVEL)) map.max = MAX_THINKING_LEVEL;
      if (Object.keys(map).length > 0) thinkingLevelMap = map;
    }

    return [
      {
        id: name,
        name: `Router ${name}`,
        reasoning: hasReasoning,
        ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
        input: ['text', 'image'] satisfies ('text' | 'image')[],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: maxContextWindow || DEFAULT_CONTEXT_WINDOW,
        maxTokens: maxOutputTokens || DEFAULT_MAX_TOKENS,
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
