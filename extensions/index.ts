import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { Api, Model, UserMessage } from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from '@earendil-works/pi-coding-agent';
import { registerCommands } from './commands';
import { loadRouterConfig, profileNames, resolveProfileName } from './config';
import { MAX_DEBUG_HISTORY } from './constants';
import { createEffortQueue } from './effort-queue';
import { modelMetadata } from './model-metadata';
import { aggregateDecisions } from './observability/stats';
import { registerRouterProvider } from './provider';
import type { ProviderHolds } from './provider-failover';
import { createRuntimeReplay } from './provider-replay';
import type { ProviderTurnCache } from './provider-turns';
import { effortAdjustments, preservesRouteCoverage } from './routing';
import {
  buildPersistedState,
  isRouterPersistedState,
  loadLastRouterProfile,
  saveLastRouterProfile,
  snapshotDecision,
} from './state';
import type {
  RouterConfig,
  RouterLayout,
  RouterMode,
  RouterPersistedState,
  RouterPinByProfile,
  RouterRuntimeActions,
  RouterThinkingByProfile,
  RouterUIAdapters,
  RouterUIPreferences,
  RouterUIView,
  RoutingDecision,
  RoutingEngine,
} from './types';
import { ROUTER_TIERS } from './types';
import { openRouterInspector, updateRouterUIStrip } from './ui';
import {
  manualModelCostNotice,
  thinkingSet,
  thinkingUnchanged,
} from './ui/notices';
import { ROUTER_OUTPUT_ENTRY, renderRouterOutput } from './ui/output';
import { openRouterQuickPanel } from './ui/quick';
import { createRouterUIRuntime } from './ui/runtime';

const hasExplicitCliModel = () =>
  process.argv
    .slice(2)
    .some((arg) => arg === '--model' || arg.startsWith('--model='));

/** Pi may restore the last physical reply instead of our non-virtual router model. */
const isRestoredRouterReply = (
  ctx: ExtensionContext,
  savedState: RouterPersistedState | undefined,
): boolean => {
  if (!savedState?.enabled || !savedState.selectedProfile || !ctx.model)
    return false;
  const branch = ctx.sessionManager.getBranch();
  const changeIndex = branch.findLastIndex(
    (entry) => entry.type === 'model_change',
  );
  const change = branch[changeIndex];
  if (
    !change ||
    change.type !== 'model_change' ||
    change.provider !== 'router' ||
    change.modelId !== savedState.selectedProfile
  )
    return false;
  const reply = branch.findLast(
    (entry, index) =>
      index > changeIndex &&
      entry.type === 'message' &&
      entry.message.role === 'assistant',
  );
  return (
    reply?.type === 'message' &&
    reply.message.role === 'assistant' &&
    reply.message.provider === ctx.model.provider &&
    reply.message.model === ctx.model.id
  );
};

/** Resolve a logical router selection only through a matching completed branch reply. */
const previousPhysicalModel = (
  ctx: ExtensionContext,
  model: Model<Api> | undefined,
  decision: RoutingDecision | undefined,
): Model<Api> | undefined => {
  if (model?.provider !== 'router') return model;
  if (
    decision?.profile !== model.id ||
    !decision.generation ||
    decision.isGenerationFailed ||
    decision.generation.modelMismatch
  )
    return;
  const entry = ctx.sessionManager
    .getBranch()
    .findLast(
      (entry) =>
        entry.type === 'message' && entry.message?.role === 'assistant',
    );
  if (
    entry?.type !== 'message' ||
    entry.message.role !== 'assistant' ||
    entry.message.stopReason === 'error' ||
    entry.message.stopReason === 'aborted' ||
    entry.message.provider !== decision.targetProvider ||
    entry.message.model !== decision.targetModelId
  )
    return;
  const actual = ctx.modelRegistry.find(
    decision.targetProvider,
    decision.targetModelId,
  );
  return actual?.provider === decision.targetProvider &&
    actual.id === decision.targetModelId
    ? actual
    : undefined;
};

const routerExtension = (pi: ExtensionAPI) => {
  let ownerSessionId: string | undefined;
  let requestEpoch = 0;
  let ownerController = new AbortController();
  let reloadController = new AbortController();
  let currentConfig: RouterConfig = { profiles: {} };
  let currentModelRegistry: ExtensionContext['modelRegistry'] | undefined;
  let currentCwd = process.cwd();
  let lastDecision: RoutingDecision | undefined;
  let debugEnabled = false;
  let routerEnabled = false;
  let selectedProfile: string | undefined;
  let widgetEnabled = true;
  let layout: Partial<RouterLayout> = {};
  let drawer: NonNullable<RouterUIPreferences['drawer']> = {};
  let drawerSignal: AbortSignal | undefined;
  let drawerProfile: string | undefined;
  const display = (): RouterLayout => ({
    placement: widgetEnabled
      ? (layout.placement ?? currentConfig.ui?.placement ?? 'below')
      : 'status',
    panel: layout.panel ?? currentConfig.ui?.panel ?? 'inline',
  });
  let lastRegisteredModels = '';
  let disposeProvider: (() => void) | undefined;
  const pinnedTierByProfile: RouterPinByProfile = {};
  const thinkingByProfile: RouterThinkingByProfile = {};
  let modeOverride: RouterMode | undefined;
  let engineOverride: RoutingEngine | undefined;
  let engineRevision = 0;
  const effortQueue = createEffortQueue();
  let resetProviderLearning: (() => void) | undefined;
  let onConfigReload: ProviderTurnCache['resetAfterReload'] | undefined;
  let onCompaction: ProviderTurnCache['onCompaction'] | undefined;
  let getActiveHolds: ProviderHolds['activeHolds'] | undefined;
  const replay = createRuntimeReplay();
  const resetObservations = () => {
    replay.reset();
    if (lastDecision?.engine) lastDecision = snapshotDecision(lastDecision);
  };
  let debugHistory: RoutingDecision[] = [];
  let lastNonRouterModel: string | undefined;
  let accumulatedCost = 0;
  let lastExtensionContext: ExtensionContext | undefined;
  let lastConfigWarnings: string[] = [];
  let lastPersistedSnapshot: string | undefined;
  let isInitialized = false;
  let isInternalModelSwitch = false;
  let isInternalThinkingChange = false;
  const pendingThinkingChanges: Array<{
    previousLevel: ThinkingLevel;
    level: ThinkingLevel;
  }> = [];
  let ignoreStartupThinkingEvent = false;

  const ownsContext = (ctx: ExtensionContext) => {
    const id = ctx.sessionManager.getSessionId?.();
    return ownerSessionId === undefined || id === ownerSessionId;
  };

  const runtimeState = {
    get requestEpoch() {
      return requestEpoch;
    },
    get ownerSignal() {
      return ownerController.signal;
    },
    get reloadSignal() {
      return reloadController.signal;
    },
    get disposeProvider() {
      return disposeProvider;
    },
    set disposeProvider(value: (() => void) | undefined) {
      disposeProvider = value;
    },
    get lastRegisteredModels() {
      return lastRegisteredModels;
    },
    set lastRegisteredModels(value: string) {
      lastRegisteredModels = value;
    },
    get currentConfig() {
      return currentConfig;
    },
    set currentConfig(value: RouterConfig) {
      if (value !== currentConfig) resetObservations();
      currentConfig = value;
    },
    get currentModelRegistry() {
      return currentModelRegistry;
    },
    get lastExtensionContext() {
      return lastExtensionContext;
    },
    get selectedProfile() {
      return selectedProfile;
    },
    set selectedProfile(value: string | undefined) {
      if (value !== selectedProfile) effortQueue.clear();
      selectedProfile = value;
    },
    get routerEnabled() {
      return routerEnabled;
    },
    set routerEnabled(value: boolean) {
      if (routerEnabled && !value) {
        effortQueue.clear();
        resetProviderLearning?.();
      }
      routerEnabled = value;
    },
    get lastDecision() {
      return lastDecision;
    },
    set lastDecision(value: RoutingDecision | undefined) {
      lastDecision = value;
    },
    thinkingByProfile,
    pinnedTierByProfile,
    set onConfigReload(value:
      | ProviderTurnCache['resetAfterReload']
      | undefined) {
      onConfigReload = value;
    },
    set onCompaction(value: ProviderTurnCache['onCompaction'] | undefined) {
      onCompaction = value;
    },
    get resetProviderLearning() {
      return resetProviderLearning;
    },
    set resetProviderLearning(value: (() => void) | undefined) {
      resetProviderLearning =
        value &&
        (() => {
          resetObservations();
          value();
        });
    },
    set getActiveHolds(value: ProviderHolds['activeHolds'] | undefined) {
      getActiveHolds = value;
    },
    get activeHolds() {
      return getActiveHolds?.() ?? [];
    },
    get decisionStats() {
      return aggregateDecisions(debugHistory);
    },
    get replaySize() {
      return replay.size;
    },
    get queuedEffort() {
      return effortQueue.direction;
    },
    get takeQueuedEffort() {
      const take = effortQueue.bind();
      if (!take) return undefined;
      return (user: UserMessage, profile: string) =>
        lastExtensionContext &&
        take(user, profile, lastExtensionContext.sessionManager);
    },
    get engineRevision() {
      return engineRevision;
    },
    get engineOverride() {
      return engineOverride;
    },
    set engineOverride(value: RoutingEngine | undefined) {
      if (value === engineOverride) return;
      engineOverride = value;
      engineRevision++;
      resetProviderLearning?.();
    },
    get modeOverride() {
      return modeOverride;
    },
    set modeOverride(value: RouterMode | undefined) {
      if (value !== modeOverride) resetObservations();
      modeOverride = value;
    },
    get accumulatedCost() {
      return accumulatedCost;
    },
    set accumulatedCost(value: number) {
      accumulatedCost = value;
    },
    get debugEnabled() {
      return debugEnabled;
    },
    set debugEnabled(value: boolean) {
      if (!value) replay.reset();
      debugEnabled = value;
    },
    get widgetEnabled() {
      const placement = display().placement;
      return placement === 'above' || placement === 'below';
    },
    set widgetEnabled(value: boolean) {
      widgetEnabled = value;
      if (value && ['status', 'hidden'].includes(display().placement)) {
        delete layout.placement;
        if (['status', 'hidden'].includes(display().placement))
          layout.placement = 'below';
      }
    },
    get debugHistory() {
      return debugHistory;
    },
    get lastNonRouterModel() {
      return lastNonRouterModel;
    },
    set lastNonRouterModel(value: string | undefined) {
      lastNonRouterModel = value;
    },
    get lastConfigWarnings() {
      return lastConfigWarnings;
    },
  };

  const routerUI = createRouterUIRuntime(runtimeState, () => {
    if (lastExtensionContext) actions.updateStatus(lastExtensionContext);
  });

  const setModelInternally = async (
    model: NonNullable<ExtensionContext['model']>,
  ) => {
    const epoch = requestEpoch;
    isInternalModelSwitch = true;
    try {
      return await pi.setModel(model);
    } catch {
      // Extension context may be stale after session teardown.
      return false;
    } finally {
      if (epoch === requestEpoch) isInternalModelSwitch = false;
    }
  };

  const setThinkingLevelInternally = (level: ThinkingLevel) => {
    let previousLevel: ThinkingLevel;
    try {
      previousLevel = pi.getThinkingLevel();
    } catch {
      return; // The session runtime may already be torn down.
    }
    const change = { previousLevel, level };
    pendingThinkingChanges.push(change);
    isInternalThinkingChange = true;
    try {
      pi.setThinkingLevel(level);
      change.level = pi.getThinkingLevel();
    } catch {
      // Extension context may be stale after session teardown.
      change.level = change.previousLevel;
    } finally {
      isInternalThinkingChange = false;
      if (change.level === change.previousLevel) {
        const index = pendingThinkingChanges.indexOf(change);
        if (index >= 0) pendingThinkingChanges.splice(index, 1);
      }
    }
  };

  const recordDebugDecision = (decision: RoutingDecision) => {
    routerUI.recordAdvice(decision);
    if (!debugEnabled) return;
    debugHistory = [...debugHistory, snapshotDecision(decision)].slice(
      -MAX_DEBUG_HISTORY,
    );
  };

  const persistState = () => {
    if (
      ownerController.signal.aborted ||
      (lastExtensionContext && !ownsContext(lastExtensionContext))
    )
      return false;
    const state = buildPersistedState({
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
    });
    const snapshot = JSON.stringify({
      ...state,
      timestamp: 0,
      lastDecision: state.lastDecision
        ? { ...state.lastDecision, timestamp: 0 }
        : undefined,
    });
    if (snapshot === lastPersistedSnapshot) {
      return true;
    }
    try {
      pi.appendEntry('router-state', {
        ...state,
        ...(ownerSessionId ? { ownerSessionId } : {}),
      });
    } catch {
      // Defensive fallback: the session_shutdown event may fire after this
      // code runs (due to event loop ordering), so isActive can still be
      // true even though the runtime is already stale.
      return false;
    }
    lastPersistedSnapshot = snapshot;
    return true;
  };

  const actions = {
    persistState,
    isCurrentContext: (ctx: ExtensionContext) =>
      !ownerController.signal.aborted && ownsContext(ctx),
    runtimeActions: (ctx: ExtensionContext): RouterRuntimeActions => {
      const signal = ownerController.signal;
      const profile = selectedProfile;
      const current = () =>
        !signal.aborted && ownsContext(ctx) && selectedProfile === profile;
      return {
        setEngine: (engine) => {
          if (!current()) return false;
          runtimeState.engineOverride = engine;
          actions.updateStatus(ctx);
          return true;
        },
        setEffort: (action) => {
          if (!current()) return false;
          if (action === 'cancel') effortQueue.clear();
          else if (
            !ownerSessionId ||
            !routerEnabled ||
            !profile ||
            !effortQueue.queue(action, profile, ctx.sessionManager)
          )
            return false;
          actions.updateStatus(ctx);
          return true;
        },
        resetCache: () => {
          if (!current() || !resetProviderLearning) return false;
          resetProviderLearning();
          actions.updateStatus(ctx);
          return true;
        },
        exportReplay: (path) => {
          if (!current()) throw new Error('No router replay captures.');
          return actions.exportReplay(ctx, path);
        },
      };
    },
    exportReplay: (ctx: ExtensionContext, path: string) => {
      if (
        !debugEnabled ||
        !ownerSessionId ||
        !ownsContext(ctx) ||
        ownerController.signal.aborted
      )
        throw new Error('No router replay captures.');
      return replay.export(ctx.sessionManager, resolve(ctx.cwd, path));
    },
    clearDebugHistory: (ctx: ExtensionContext) => {
      const previous = debugHistory;
      debugHistory = [];
      if (!persistState()) {
        debugHistory = previous;
        return false;
      }
      replay.reset();
      actions.updateStatus(ctx);
      return true;
    },
    syncPiThinkingLevel: setThinkingLevelInternally,
    updateStatus: (ctx: ExtensionContext) => {
      const adapters = uiAdapters(ctx);
      const snapshot = routerUI.adapters.getSnapshot();
      const { placement } = display();
      if (
        drawerSignal !== adapters.signal ||
        drawerProfile !== snapshot.profile ||
        snapshot.lifecycle === 'off' ||
        placement === 'hidden' ||
        placement === 'status'
      ) {
        drawer = {};
        drawerSignal = adapters.signal;
        drawerProfile = snapshot.profile;
      }
      updateRouterUIStrip(ctx, snapshot, {
        placement,
        drawer,
        adapters,
        openQuick: () => {
          if (!adapters.signal?.aborted && ownsContext(ctx))
            void showUI(ctx, 'quick').catch(() =>
              ctx.ui.notify('Reopen /router.', 'warning'),
            );
        },
        widgetEnabled,
        statusLine: currentConfig.ui?.statusLine,
      });
      routerUI.publish();
    },
    reloadConfig: (
      ctx?: ExtensionContext,
      options?: { manual?: boolean; deferStatus?: boolean },
    ) => {
      reloadController.abort();
      reloadController = new AbortController();
      const loaded = loadRouterConfig(currentCwd);
      lastConfigWarnings = loaded.warnings;
      const unchanged =
        options?.manual &&
        (loaded.failed || isDeepStrictEqual(loaded.config, currentConfig));
      // No new config means no change to physical ownership or committed intent.
      // Pending route work is fenced by reloadController even on read failure.
      if (!unchanged) {
        ownerController.abort();
        ownerController = new AbortController();
        requestEpoch += 1;
        isInternalModelSwitch = false;
        pendingThinkingChanges.length = 0;
        effortQueue.clear();
        resetObservations();
        routerUI.reset();
        currentConfig = loaded.config;
        if (!options?.manual) debugEnabled = currentConfig.debug ?? false;
        selectedProfile = resolveProfileName(currentConfig, selectedProfile);
        actions.registerRouterProvider();
      } else {
        onConfigReload?.(!loaded.failed);
        if (!loaded.failed) {
          effortQueue.clear();
          resetObservations();
          routerUI.reset();
          // Config equality does not imply identical live registry metadata.
          // Registration is replaced only if the advertised models changed.
          actions.registerRouterProvider();
        }
      }
      if (ctx) {
        if (!options?.deferStatus) actions.updateStatus(ctx);
        if (lastConfigWarnings.length > 0) {
          ctx.ui.notify(
            `Router Configuration Warnings:\n${lastConfigWarnings.join('\n')}`,
            'warning',
          );
        }
      }
      return !loaded.failed;
    },
    ensureValidActiveRouterProfile: async (ctx: ExtensionContext) => {
      if (ctx.model?.provider !== 'router') {
        return;
      }
      if (Object.hasOwn(currentConfig.profiles, ctx.model.id)) {
        selectedProfile = ctx.model.id;
        routerEnabled = true;
        return;
      }

      ctx.ui.notify(
        `Router profile "${ctx.model.id}" is no longer configured.`,
        'warning',
      );
      routerEnabled = false;
      selectedProfile = undefined;
    },
    switchToRouterProfile: async (
      profileName: string,
      ctx: ExtensionContext,
      strict = true,
    ) => {
      if (!Object.hasOwn(currentConfig.profiles, profileName)) {
        if (strict) {
          ctx.ui.notify(`Unknown router profile: ${profileName}`, 'error');
        }
        return false;
      }

      // Ensure the provider is registered with current capacities for this profile
      actions.registerRouterProvider();

      const routerModel = ctx.modelRegistry.find('router', profileName);
      if (!routerModel) {
        ctx.ui.notify(`Unknown router profile: ${profileName}`, 'error');
        return false;
      }
      if (ctx.model && ctx.model.provider !== 'router') {
        lastNonRouterModel = `${ctx.model.provider}/${ctx.model.id}`;
      }
      const epoch = requestEpoch;
      const success = await setModelInternally(routerModel);
      if (epoch !== requestEpoch || !ownsContext(ctx)) return false;
      if (!success) {
        ctx.ui.notify(`Failed to switch to router/${profileName}`, 'error');
        return false;
      }
      runtimeState.selectedProfile = profileName;
      routerEnabled = true;
      saveLastRouterProfile(profileName);
      persistState();
      actions.updateStatus(ctx);
      return true;
    },
    registerRouterProvider: () => {
      registerRouterProvider(pi, runtimeState, {
        persistState,
        recordDebugDecision,
        updateStatus: actions.updateStatus,
        syncPiThinkingLevel: setThinkingLevelInternally,
        beginRequest: routerUI.beginRequest,
        beginReplay: () =>
          debugEnabled && ownerSessionId && lastExtensionContext
            ? replay.begin(lastExtensionContext.sessionManager, ownerSessionId)
            : undefined,
      });
    },
  };

  const uiAdapters = (ctx: ExtensionContext): RouterUIAdapters => {
    const { signal } = routerUI.adapters;
    return {
      ...routerUI.adapters,
      runtimeActions: actions.runtimeActions(ctx),
      layout: {
        get: display,
        set: (change) => {
          if (signal?.aborted || !actions.isCurrentContext(ctx)) return;
          const previous = layout;
          const enabled = widgetEnabled;
          layout = change === 'reset' ? {} : { ...layout, ...change };
          if (change === 'reset' || change.placement) widgetEnabled = true;
          if (!persistState()) {
            layout = previous;
            widgetEnabled = enabled;
            ctx.ui.notify(
              'Could not save router layout. No change applied.',
              'error',
            );
          }
          actions.updateStatus(ctx);
        },
      },
    };
  };

  actions.reloadConfig();

  const restoreBranchState = (
    ctx: ExtensionContext,
    allowLegacy: boolean,
    hasExplicitStartupModel = false,
  ) => {
    const savedState = ctx.sessionManager
      .getBranch()
      .map((entry) =>
        entry.type === 'custom' && entry.customType === 'router-state'
          ? entry.data
          : undefined,
      )
      .findLast(
        (value): value is RouterPersistedState =>
          isRouterPersistedState(value) &&
          (value.ownerSessionId === undefined
            ? allowLegacy
            : value.ownerSessionId === ownerSessionId),
      );

    // Commands, provider and UI share these maps. Replace their contents in place.
    for (const key of Object.keys(pinnedTierByProfile)) {
      delete pinnedTierByProfile[key];
    }
    for (const key of Object.keys(thinkingByProfile)) {
      delete thinkingByProfile[key];
    }
    Object.assign(pinnedTierByProfile, savedState?.pinByProfile);
    Object.assign(
      thinkingByProfile,
      structuredClone(savedState?.thinkingByProfile),
    );
    if (savedState?.pinTier) {
      // The legacy pin belongs to the saved profile, not necessarily Pi's current one.
      const profile = resolveProfileName(
        currentConfig,
        savedState.selectedProfile,
      );
      if (profile) pinnedTierByProfile[profile] = savedState.pinTier;
    }
    modeOverride = savedState?.modeOverride;
    debugEnabled = savedState?.debugEnabled ?? currentConfig.debug ?? false;
    widgetEnabled = savedState?.widgetEnabled ?? true;
    layout = { ...savedState?.layout };
    accumulatedCost = savedState?.accumulatedCost ?? 0;
    debugHistory =
      savedState?.debugHistory
        ?.slice(-MAX_DEBUG_HISTORY)
        .map(snapshotDecision) ?? [];
    lastDecision =
      !hasExplicitStartupModel && savedState?.lastDecision
        ? snapshotDecision(savedState.lastDecision)
        : undefined;
    return savedState;
  };

  const restoreStateFromSession = async (
    ctx: ExtensionContext,
    startReason: SessionStartEvent['reason'],
  ) => {
    const nextOwner = ctx.sessionManager.getSessionId?.();
    if (
      ownerSessionId !== nextOwner ||
      startReason === 'new' ||
      startReason === 'fork'
    ) {
      selectedProfile = undefined;
      lastNonRouterModel = undefined;
    }
    ownerSessionId = nextOwner;
    lastPersistedSnapshot = undefined;
    ignoreStartupThinkingEvent =
      startReason === 'startup' ||
      startReason === 'new' ||
      startReason === 'reload' ||
      startReason === 'fork';
    lastExtensionContext = ctx;
    currentModelRegistry = ctx.modelRegistry;
    currentCwd = ctx.cwd;
    actions.reloadConfig(ctx, { deferStatus: true });
    const restoringEpoch = requestEpoch;
    const hasExplicitStartupModel =
      startReason === 'startup' && hasExplicitCliModel();

    // Pi's active physical model may come from the SDK, not just CLI flags.
    const physicalModel =
      ctx.model?.provider === 'router' ? undefined : ctx.model;
    routerEnabled = ctx.model?.provider === 'router';
    selectedProfile =
      ctx.model?.provider === 'router'
        ? resolveProfileName(currentConfig, ctx.model.id)
        : resolveProfileName(currentConfig, selectedProfile);
    engineOverride = undefined;
    const savedState = restoreBranchState(
      ctx,
      startReason !== 'fork' && startReason !== 'new',
      hasExplicitStartupModel,
    );

    const restoredReply =
      !!physicalModel &&
      !hasExplicitStartupModel &&
      (startReason === 'startup' || startReason === 'resume') &&
      isRestoredRouterReply(ctx, savedState);
    if (physicalModel && !restoredReply)
      lastNonRouterModel = `${physicalModel.provider}/${physicalModel.id}`;

    await actions.ensureValidActiveRouterProfile(ctx);
    if (restoringEpoch !== requestEpoch || !ownsContext(ctx)) return;

    if (savedState && !hasExplicitStartupModel) {
      selectedProfile = resolveProfileName(
        currentConfig,
        savedState.selectedProfile,
      );
      routerEnabled =
        (!physicalModel || restoredReply) &&
        savedState.enabled &&
        selectedProfile !== undefined;
      if (!physicalModel || restoredReply)
        lastNonRouterModel =
          savedState.lastNonRouterModel ?? lastNonRouterModel;
    } else if (
      ctx.model?.provider === 'router' &&
      (startReason === 'startup' || startReason === 'new') &&
      !hasExplicitStartupModel
    ) {
      const lastProfile = resolveProfileName(
        currentConfig,
        loadLastRouterProfile(),
      );
      if (lastProfile) {
        selectedProfile = lastProfile;
        routerEnabled = true;
      }
    }

    if (routerEnabled && selectedProfile) {
      const routerModel = ctx.modelRegistry.find('router', selectedProfile);
      if (routerModel) {
        const success = await setModelInternally(routerModel);
        if (restoringEpoch !== requestEpoch || !ownsContext(ctx)) return;
        if (!success) {
          ctx.ui.notify(
            `Failed to restore router/${selectedProfile} after relaunch.`,
            'warning',
          );
          routerEnabled = false;
        } else if (runtimeState.lastDecision) {
          // Sync pi's thinking level display with the router's last decision
          setThinkingLevelInternally(runtimeState.lastDecision.thinking);
        }
      } else {
        ctx.ui.notify(
          `Unable to restore router/${selectedProfile}; model is unavailable.`,
          'warning',
        );
        routerEnabled = false;
        ctx.ui.setHiddenThinkingLabel?.();
      }
    } else {
      ctx.ui.setHiddenThinkingLabel?.();
    }

    persistState();
    actions.updateStatus(ctx);
  };

  pi.registerEntryRenderer(ROUTER_OUTPUT_ENTRY, renderRouterOutput);

  let openSignal: AbortSignal | undefined;
  const showUI = async (ctx: ExtensionContext, tab: RouterUIView | 'quick') => {
    const adapters = uiAdapters(ctx);
    if (ctx.mode === 'tui') {
      if (openSignal && !openSignal.aborted) return;
      openSignal = adapters.signal;
    }
    try {
      const destination =
        tab === 'quick' && ctx.mode === 'tui'
          ? await openRouterQuickPanel(ctx, adapters, {
              names: () => profileNames(currentConfig),
              select: (profile) => actions.switchToRouterProfile(profile, ctx),
            })
          : tab === 'quick'
            ? 'now'
            : tab;
      if (!destination || adapters.signal?.aborted) return;
      const text = await openRouterInspector(ctx, adapters, destination);
      if (!text) return;
      if (ctx.mode === 'print') process.stderr.write(`${text}\n`);
      else if (ctx.mode === 'json')
        pi.sendMessage(
          {
            customType: 'router-inspector',
            content: text,
            display: true,
            details: undefined,
          },
          { triggerTurn: false },
        );
      else ctx.ui.notify(text, 'info');
    } finally {
      if (ctx.mode === 'tui' && openSignal === adapters.signal)
        openSignal = undefined;
    }
  };
  registerCommands(pi, runtimeState, actions, showUI);

  const activatePendingAtUserBoundary = async (
    ctx: ExtensionContext,
  ): Promise<void> => {
    if (!ownsContext(ctx)) return;
    const epoch = requestEpoch;
    if (!routerUI.activatePending()) {
      ctx.ui.notify(
        'Pending router controls discarded: configuration changed or route became unavailable.',
        'warning',
      );
    } else {
      actions.registerRouterProvider();
      const selected = ctx.model;
      const refreshed =
        selected?.provider === 'router'
          ? ctx.modelRegistry.find('router', selected.id)
          : undefined;
      if (
        selected &&
        refreshed &&
        (selected.contextWindow !== refreshed.contextWindow ||
          selected.maxTokens !== refreshed.maxTokens ||
          selected.reasoning !== refreshed.reasoning ||
          JSON.stringify(selected.thinkingLevelMap) !==
            JSON.stringify(refreshed.thinkingLevelMap))
      ) {
        await setModelInternally(refreshed);
        if (epoch !== requestEpoch || !ownsContext(ctx)) return;
      }
    }
    persistState();
    actions.updateStatus(ctx);
  };
  pi.on('before_agent_start', async (event, ctx) => {
    // Pi 1.4 also emits this hook for custom turns; earlier supported Pi emits only user prompts.
    if ('messageType' in event && event.messageType !== 'user') return;
    await activatePendingAtUserBoundary(ctx);
  });
  // Consumed steering/follow-up users do not emit before_agent_start. Pi awaits message_end handlers before continuing.
  pi.on('message_end', async (event, ctx) => {
    if (event.message.role === 'user' && routerUI.hasPending())
      await activatePendingAtUserBoundary(ctx);
  });
  pi.on('session_before_compact', (event, ctx) => {
    if (ownsContext(ctx))
      onCompaction?.(event, ctx.sessionManager.getSessionId());
  });
  pi.on('session_compact_failed', (_event, ctx) => {
    if (ownsContext(ctx))
      onCompaction?.(undefined, ctx.sessionManager.getSessionId());
  });
  pi.on('session_compact', (event, ctx) => {
    if (!ownsContext(ctx)) return;
    onCompaction?.(event, ctx.sessionManager.getSessionId());
    resetProviderLearning?.();
  });
  pi.on('session_tree', (_event, ctx) => {
    if (!ownsContext(ctx)) return;
    ownerController.abort();
    ownerController = new AbortController();
    requestEpoch += 1;
    isInternalModelSwitch = false;
    ignoreStartupThinkingEvent = false;
    engineOverride = undefined;
    effortQueue.clear();
    replay.reset();
    lastPersistedSnapshot = undefined;
    lastExtensionContext = ctx;
    const savedState = restoreBranchState(ctx, !ownerSessionId);
    // Pi changes the branch, not the active model. Do not switch or append on navigation.
    const active = ctx.model;
    selectedProfile = resolveProfileName(
      currentConfig,
      active?.provider === 'router' ? active.id : savedState?.selectedProfile,
    );
    routerEnabled =
      active?.provider === 'router' && selectedProfile !== undefined;
    lastNonRouterModel =
      active && active.provider !== 'router'
        ? `${active.provider}/${active.id}`
        : savedState?.lastNonRouterModel;
    ctx.ui.setHiddenThinkingLabel?.();
    routerUI.reset();
    actions.registerRouterProvider();
    actions.updateStatus(ctx);
  });
  pi.on('session_shutdown', (_event, ctx) => {
    if (!ownsContext(ctx)) return;
    ownerController.abort();
    requestEpoch += 1;
    engineOverride = undefined;
    effortQueue.clear();
    resetObservations();
    getActiveHolds = undefined;
    routerUI.reset();
  });

  pi.on('session_start', async (event, ctx) => {
    isInitialized = true;
    await restoreStateFromSession(ctx, event.reason);
    if (!ownsContext(ctx)) return;
    if (debugEnabled) {
      ctx.ui.notify(
        `Router initialized with profiles: ${profileNames(currentConfig).join(', ')}`,
        'info',
      );
    }
  });

  // SDK consumers must instantiate a fresh extension factory for each native session.
  // Foreign events from an inherited runtime cannot take ownership without session_start.
  const ensureInitializedFromContext = (ctx: ExtensionContext): boolean => {
    if (!ownsContext(ctx)) return false;
    if (!currentModelRegistry) {
      ownerSessionId = ctx.sessionManager.getSessionId?.();
      currentModelRegistry = ctx.modelRegistry;
      lastExtensionContext = ctx;
      currentCwd = ctx.cwd;
      actions.reloadConfig(ctx);
    }
    return true;
  };

  pi.on('turn_start', async (_event, ctx) => {
    if (!ensureInitializedFromContext(ctx)) return;
    ignoreStartupThinkingEvent = false;
  });

  pi.on('model_select', async (event, ctx) => {
    // Ensure the model registry is captured even if session_start hasn't fired
    // (e.g. in subagent contexts spawned by pi-dynamic-workflows).
    if (!ensureInitializedFromContext(ctx)) return;
    if (!isInitialized || isInternalModelSwitch) return;
    const epoch = requestEpoch;
    if (event.model.provider === 'router') {
      const profileName = resolveProfileName(currentConfig, event.model.id);
      if (!profileName) {
        ctx.ui.notify(`Unknown router profile: ${event.model.id}`, 'error');
        return;
      }

      // If the selected model has stale capacities (e.g. from the initial registration),
      // re-apply the model from the registry to force a TUI refresh.
      const registryModel = ctx.modelRegistry.find('router', profileName);
      if (
        registryModel &&
        (registryModel.contextWindow !== event.model.contextWindow ||
          registryModel.maxTokens !== event.model.maxTokens)
      ) {
        await setModelInternally(registryModel);
        if (epoch !== requestEpoch || !ownsContext(ctx)) return;
      }

      routerEnabled = true;
      runtimeState.selectedProfile = profileName;
      actions.registerRouterProvider();
      saveLastRouterProfile(profileName);
    } else {
      runtimeState.routerEnabled = false;
      lastNonRouterModel = `${event.model.provider}/${event.model.id}`;
      ctx.ui.setHiddenThinkingLabel?.();
      if (
        ctx.mode === 'tui' &&
        (event.source === 'set' || event.source === 'cycle')
      ) {
        const previous = previousPhysicalModel(
          ctx,
          event.previousModel,
          lastDecision,
        );
        if (previous) {
          const target = (model: Model<Api>) => ({
            model,
            cache: modelMetadata(currentConfig, `${model.provider}/${model.id}`)
              ?.cache,
            retention:
              process.env.PI_CACHE_RETENTION === 'long'
                ? ('long' as const)
                : undefined,
          });
          const notice = manualModelCostNotice(
            target(previous),
            target(event.model),
            ctx.getContextUsage?.()?.tokens,
          );
          if (notice) ctx.ui.notify(notice, 'warning');
        }
      }
    }
    persistState();
    actions.updateStatus(ctx);
  });

  pi.on('turn_end', async (_event, ctx) => {
    if (!ensureInitializedFromContext(ctx)) return;
    const epoch = requestEpoch;
    if (routerEnabled && selectedProfile && ctx.model?.provider !== 'router') {
      const routerModel = ctx.modelRegistry.find('router', selectedProfile);
      if (routerModel) {
        await setModelInternally(routerModel);
        if (epoch !== requestEpoch || !ownsContext(ctx)) return;
      }
    }
    persistState();
    actions.updateStatus(ctx);
  });

  pi.on('thinking_level_select', (event, ctx) => {
    if (!ensureInitializedFromContext(ctx)) return;
    if (isInternalModelSwitch) return;
    if (isInternalThinkingChange) {
      pendingThinkingChanges.pop();
      return;
    }
    // Pi emits without awaiting extension handlers; earlier handlers can delay this echo.
    const internalChange = pendingThinkingChanges.findIndex(
      (change) =>
        change.previousLevel === event.previousLevel &&
        change.level === event.level,
    );
    if (internalChange >= 0) {
      pendingThinkingChanges.splice(internalChange, 1);
      return;
    }
    if (!isInitialized || !routerEnabled || !selectedProfile) return;
    if (ignoreStartupThinkingEvent) {
      ignoreStartupThinkingEvent = false;
      return;
    }
    // Pi applies a new model before it emits that switch's thinking change and
    // model_select; only a change on the active router profile is a user choice.
    if (
      ctx.model?.provider !== 'router' ||
      resolveProfileName(currentConfig, ctx.model.id) !== selectedProfile
    )
      return;

    // User changed pi's thinking level (e.g. via shift+tab).
    // Apply as an all-tier thinking override for the active router profile.
    const overrides = Object.hasOwn(thinkingByProfile, selectedProfile)
      ? { ...thinkingByProfile[selectedProfile] }
      : {};
    for (const t of ROUTER_TIERS) {
      overrides[t] = event.level;
    }
    const activeProfile = currentConfig.profiles[selectedProfile];
    if (!activeProfile) return;
    if (
      preservesRouteCoverage(
        activeProfile,
        (provider, id) => ctx.modelRegistry.find(provider, id),
        overrides,
        currentConfig.activityRouting !== 'off',
      ) === false
    ) {
      actions.syncPiThinkingLevel(event.previousLevel);
      ctx.ui.notify(thinkingUnchanged(event.level), 'warning');
      return;
    }
    thinkingByProfile[selectedProfile] = overrides;
    persistState();
    actions.updateStatus(ctx);
    const adjusted = effortAdjustments(
      activeProfile,
      (provider, id) => ctx.modelRegistry.find(provider, id),
      event.level,
      currentConfig.activityRouting !== 'off',
    );
    if (adjusted.length > 0)
      ctx.ui.notify(thinkingSet(event.level, adjusted), 'info');
  });
};

export default routerExtension;
