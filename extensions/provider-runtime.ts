import { setTimeout as delay } from 'node:timers/promises';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  isContextOverflow,
  isRetryableAssistantError,
  type Model,
  type SimpleStreamOptions,
  type UserMessage,
} from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  classifierEvidence,
  localOutputMessageIndices,
  notificationMessageIndices,
  promptControlUser,
  unmarkedIntercomTurn,
} from './context';
import type { EffortClaim } from './effort-queue';
import { modeForProfile } from './modes';
import type { ProviderHolds } from './provider-failover';
import {
  type GenerationOutcome,
  isProviderAbort,
  runGenerationAttempts,
} from './provider-generation';
import { branchIds } from './provider-learning';
import {
  createRouterRequestIdentity,
  prepareRouterRequest,
  type RequestScope,
} from './provider-request';
import type { ProviderTurnCache } from './provider-turns';
import { snapshotDecision } from './state';
import type {
  RouterConfig,
  RouterMode,
  RouterPinByProfile,
  RouterRequestObservation,
  RouterThinkingByProfile,
  RoutingDecision,
  RoutingEngine,
} from './types';
import { modelChangeNotice, queuedEffortNotice } from './ui/notices';

const REGISTRY_WAIT_TIMEOUT_MS = 5000;
const REGISTRY_WAIT_INITIAL_DELAY_MS = 50;
const REGISTRY_WAIT_MAX_DELAY_MS = 500;

type RequestContext = {
  sessionManager: Pick<
    ExtensionContext['sessionManager'],
    'getBranch' | 'getSessionId'
  >;
  mode?: ExtensionContext['mode'];
  ui: Pick<ExtensionContext['ui'], 'setHiddenThinkingLabel'> &
    Partial<Pick<ExtensionContext['ui'], 'notify'>>;
};

export interface ProviderControls {
  readonly reloadSignal?: AbortSignal | undefined;
  readonly engineOverride?: RoutingEngine | undefined;
  readonly engineRevision?: number | undefined;
  readonly takeQueuedEffort?:
    | ((user: UserMessage, profile: string) => EffortClaim)
    | undefined;
}

interface ProviderStreamState extends ProviderControls {
  readonly requestEpoch?: number;
  readonly ownerSignal?: AbortSignal;
  readonly currentModelRegistry: ExtensionContext['modelRegistry'] | undefined;
  readonly currentConfig: RouterConfig;
  readonly lastExtensionContext: RequestContext | undefined;
  readonly pinnedTierByProfile: RouterPinByProfile;
  readonly thinkingByProfile: RouterThinkingByProfile;
  readonly modeOverride?: RouterMode | undefined;
  selectedProfile: string | undefined;
  routerEnabled: boolean;
  lastDecision: RoutingDecision | undefined;
  accumulatedCost: number;
  readonly registryTimeoutMs?: number;
}

interface ProviderStreamActions {
  persistState: () => void;
  recordDebugDecision: (decision: RoutingDecision) => void;
  updateStatus: () => void;
  syncPiThinkingLevel: (level: ThinkingLevel) => void;
  beginRequest?: (profile: string) => (event: RouterRequestObservation) => void;
}

interface RouterStreamInput {
  recordReplay?: ((decision: RoutingDecision) => void) | undefined;
  registrationSignal?: AbortSignal;
  registrationEpoch?: number;
  model: Model<Api>;
  context: Context;
  options?: SimpleStreamOptions;
  stream: AssistantMessageEventStream;
  state: ProviderStreamState;
  actions: ProviderStreamActions;
  cache: ProviderTurnCache;
  holds: ProviderHolds;
}

interface ActiveRouterStreamInput extends RouterStreamInput {
  isCurrent: () => boolean;
  beginGeneration: () => void;
  isLatestStream: () => boolean;
}

interface PreparedStreamRequest {
  request: Awaited<ReturnType<typeof prepareRouterRequest>>;
  registry: NonNullable<ProviderStreamState['currentModelRegistry']>;
}

export const waitForRegistry = async (
  state: {
    readonly currentModelRegistry:
      | ExtensionContext['modelRegistry']
      | undefined;
  },
  timeoutMs: number = REGISTRY_WAIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ExtensionContext['modelRegistry'] | undefined> => {
  signal?.throwIfAborted();
  if (state.currentModelRegistry) return state.currentModelRegistry;

  const start = Date.now();
  let interval = REGISTRY_WAIT_INITIAL_DELAY_MS;
  while (Date.now() - start < timeoutMs) {
    await delay(
      Math.min(interval, timeoutMs - (Date.now() - start)),
      undefined,
      { signal },
    );
    if (state.currentModelRegistry) return state.currentModelRegistry;
    interval = Math.min(interval * 2, REGISTRY_WAIT_MAX_DELAY_MS);
  }
  return undefined;
};

const prepareStreamRequest = async (
  input: ActiveRouterStreamInput,
  onTurnIdentified: (turn: string, config: RouterConfig) => void,
): Promise<PreparedStreamRequest> => {
  const { model, context, options, state, cache } = input;
  const { takeQueuedEffort, reloadSignal } = state;
  const routingSignal =
    reloadSignal && options?.signal
      ? AbortSignal.any([reloadSignal, options.signal])
      : (reloadSignal ?? options?.signal);
  const registry = await waitForRegistry(
    state,
    state.registryTimeoutMs,
    routingSignal,
  );
  if (!registry)
    throw new Error(
      'Router provider initialization timed out. session_start may not have fired.',
    );

  routingSignal?.throwIfAborted();
  const config = state.currentConfig;
  const profile = Object.hasOwn(config.profiles, model.id)
    ? config.profiles[model.id]
    : undefined;
  if (!profile) throw new Error(`Unknown router profile: ${model.id}`);
  state.selectedProfile = model.id;
  state.routerEnabled = true;

  const pinnedTier = Object.hasOwn(state.pinnedTierByProfile, model.id)
    ? state.pinnedTierByProfile[model.id]
    : undefined;
  const thinkingOverrides = Object.hasOwn(state.thinkingByProfile, model.id)
    ? state.thinkingByProfile[model.id]
    : undefined;
  const extensionContext = state.lastExtensionContext;
  const entries = extensionContext?.sessionManager.getBranch() ?? [];
  const notifications = notificationMessageIndices(
    context,
    entries,
    profile.notificationTypes,
  );
  const localOutput = new Set(localOutputMessageIndices(context, entries));
  const ignored = new Set([...notifications, ...localOutput]);
  const routingContext = {
    ...context,
    messages: context.messages.filter((_message, index) => !ignored.has(index)),
  };
  const branch = branchIds(entries);
  const owner = extensionContext?.sessionManager.getSessionId?.();
  const { engineRevision } = state;
  const controls = JSON.stringify([
    pinnedTier,
    thinkingOverrides,
    config.maxSessionBudget,
  ]);
  const entryCount = entries.length;
  const isNativeRequestCurrent = (scope: RequestScope = 'policy') => {
    if (
      !input.isCurrent() ||
      (scope !== 'policy' && !input.isLatestStream()) ||
      !state.routerEnabled ||
      state.selectedProfile !== model.id
    )
      return false;
    if (
      scope !== 'completion' &&
      ((scope === 'policy' && routingSignal?.aborted) ||
        state.engineRevision !== engineRevision ||
        controls !==
          JSON.stringify([
            state.pinnedTierByProfile[model.id],
            state.thinkingByProfile[model.id],
            state.currentConfig.maxSessionBudget,
          ]))
    )
      return false;
    const manager = state.lastExtensionContext?.sessionManager;
    if (owner !== manager?.getSessionId?.()) return false;
    const liveEntries = manager?.getBranch() ?? [];
    if (
      liveEntries
        .slice(entryCount)
        .some(
          (entry) => entry.type === 'message' && entry.message?.role === 'user',
        )
    )
      return false;
    const current = branchIds(liveEntries);
    return branch.every((id, index) => current[index] === id);
  };
  const sessionId = owner ?? options?.sessionId;
  const identity = createRouterRequestIdentity(
    routingContext,
    sessionId,
    branch,
    owner,
  );
  if (identity.turn) onTurnIdentified(identity.turn, config);
  const modeFor = (current: RouterConfig) =>
    modeForProfile(current, model.id, state.modeOverride);
  const request = await prepareRouterRequest({
    profileName: model.id,
    profile,
    config,
    getCurrentConfig: () => state.currentConfig,
    isNativeRequestCurrent,
    context,
    notificationIndices: [...ignored],
    classifierEvidence: classifierEvidence(context, notifications, localOutput),
    unmarkedIntercom: unmarkedIntercomTurn(context, entries, ignored),
    getControlUser: () =>
      promptControlUser(
        context,
        state.lastExtensionContext?.sessionManager.getBranch() ?? entries,
        [...ignored],
      ),
    registry,
    identity,
    ...(pinnedTier ? { pinnedTier } : {}),
    ...(thinkingOverrides ? { thinkingOverrides } : {}),
    mode: modeFor(config),
    getCurrentMode: () => modeFor(state.currentConfig),
    engineRevision,
    ...(takeQueuedEffort
      ? {
          takeQueuedEffort: (user: UserMessage) =>
            takeQueuedEffort(user, model.id),
        }
      : {}),
    getCurrentEngine: () => state.engineOverride ?? profile.engine ?? 'table',
    cacheRetention:
      options?.cacheRetention ??
      ((options?.env?.PI_CACHE_RETENTION || process.env.PI_CACHE_RETENTION) ===
      'long'
        ? 'long'
        : undefined),
    holds: input.holds,
    accumulatedCost: state.accumulatedCost,
    lastDecision: state.lastDecision,
    ...(routingSignal ? { signal: routingSignal } : {}),
    generationSignal: options?.signal,
    cache,
    recordReplay: input.recordReplay,
    onReview: (decision) => {
      if (!isNativeRequestCurrent() || state.currentConfig !== config) return;
      input.actions.recordDebugDecision(decision);
      input.actions.persistState();
      input.actions.updateStatus();
    },
  });
  if (
    !isNativeRequestCurrent() ||
    state.currentConfig !== config ||
    config.profiles[model.id] !== profile
  )
    throw new DOMException('Router request superseded', 'AbortError');
  return { request, registry };
};

const runGeneration = async (
  input: RouterStreamInput,
  prepared: PreparedStreamRequest,
  observe: (event: RouterRequestObservation) => void,
): Promise<GenerationOutcome> => {
  const { context, options, state, actions, stream, cache } = input;
  const { request, registry } = prepared;
  const decision = request.decision;
  const previousDecision = state.lastDecision;
  state.lastDecision = decision;
  observe({ stage: 'selected', decision });
  try {
    const context = state.lastExtensionContext;
    const skipped =
      !request.toolContinuation && queuedEffortNotice(decision.promptControl);
    if (skipped) context?.ui.notify?.(skipped, 'warning');
    const notice = modelChangeNotice(previousDecision, decision);
    if (notice && context?.mode === 'tui') context.ui.notify?.(notice, 'info');
  } catch {
    // Stale extension context — a notice is not worth failing the request.
  }

  let shownThinking = decision.thinking;
  try {
    actions.syncPiThinkingLevel(shownThinking);
    actions.updateStatus();
  } catch {
    // Stale extension context — skip non-critical UI updates.
  }

  return await runGenerationAttempts({
    context,
    ...(options ? { options } : {}),
    stream,
    registry,
    request,
    cache,
    holds: input.holds,
    onHold: (notice) => {
      try {
        const ctx = state.lastExtensionContext;
        if (ctx?.mode === 'tui') ctx.ui.notify?.(notice, 'warning');
      } catch {
        // A UI teardown cannot change delegation.
      }
    },
    onCost: (cost) => {
      state.accumulatedCost += cost;
    },
    onObservation: observe,
    onAttemptTarget: (target, thinking) => {
      try {
        if (thinking !== shownThinking) {
          actions.syncPiThinkingLevel(thinking);
          shownThinking = thinking;
        }
        const ui = input.state.lastExtensionContext?.ui;
        if (thinking !== 'off') {
          ui?.setHiddenThinkingLabel?.(
            `Thinking (${target.provider}/${target.modelId})...`,
          );
        } else {
          ui?.setHiddenThinkingLabel?.();
        }
      } catch {
        // Stale extension context — skip non-critical UI updates.
      }
    },
  });
};

// An immutable in-flight attempt chain can finish after routing is invalidated.
// Do not let Pi start a new chain from the stale route's transient error.
const withoutStaleRecovery = (message: AssistantMessage): AssistantMessage =>
  isRetryableAssistantError(message) || isContextOverflow(message)
    ? {
        ...message,
        errorMessage:
          'Provider request failed after routing changed. Retry manually if needed.',
      }
    : message;

const startStream = (input: ActiveRouterStreamInput): void => {
  const { model, options, stream, actions, cache } = input;
  let observer: ((event: RouterRequestObservation) => void) | undefined;
  try {
    observer = actions.beginRequest?.(model.id);
  } catch {
    observer = undefined;
  }
  const observe = (event: RouterRequestObservation) => {
    try {
      observer?.(event);
    } catch {
      // UI cannot change routing or retries.
    }
  };

  void (async () => {
    let partialMessage: AssistantMessage | undefined;
    let discardAdvice: (() => void) | undefined;
    let generationSucceeded = false;
    let generationAborted = false;
    let discardLearning: (() => void) | undefined;
    let persistenceCompleted = false;
    let staleRouting = false;
    try {
      const prepared = await prepareStreamRequest(input, (turn, config) => {
        discardAdvice = () => {
          if (input.isLatestStream()) cache.deleteAdvisedDecision(turn, config);
        };
      });
      discardLearning = prepared.request.discard;
      options?.signal?.throwIfAborted();
      if (!prepared.request.current())
        throw new DOMException('Router request superseded', 'AbortError');
      input.beginGeneration();
      const previousDecision = input.state.lastDecision;
      const outcome = await runGeneration(input, prepared, observe);
      generationSucceeded = outcome.generationSucceeded;
      generationAborted = outcome.generationAborted;
      const { decision, current, canRecordCompletion } = prepared.request;
      staleRouting = !current();
      if (
        generationAborted ||
        !canRecordCompletion() ||
        (!generationSucceeded && !current())
      ) {
        if (input.state.lastDecision === decision)
          input.state.lastDecision = previousDecision;
      } else {
        if (!generationSucceeded) decision.isGenerationFailed = true;
        // A control change can snapshot the decision before the physical reply ends.
        else if (!current())
          input.state.lastDecision = snapshotDecision(decision);
        actions.recordDebugDecision(decision);
      }
      if (outcome.status === 'failed') {
        partialMessage = outcome.partialMessage;
        // Pi alone initiates recovery. Classify the router error Pi will see,
        // never a physical response or a failure after output.
        const { onControlFailure } = prepared.request;
        if (
          outcome.controlFailure &&
          !generationAborted &&
          onControlFailure &&
          decision.promptControl &&
          current() &&
          canRecordCompletion()
        ) {
          const error =
            outcome.error instanceof Error
              ? outcome.error.message
              : String(outcome.error);
          partialMessage = createErrorMessage(model, error);
          const overflow = isContextOverflow(partialMessage);
          if (overflow || outcome.controlFailure === 'exhausted')
            onControlFailure(decision.promptControl, error, overflow);
        }
        throw outcome.error;
      }
      try {
        actions.persistState();
        persistenceCompleted = true;
      } catch {
        // Ignore: extension context may be stale after session teardown.
      }
      const terminal = outcome.terminalEvent;
      stream.push(
        staleRouting && terminal.type === 'error'
          ? { ...terminal, error: withoutStaleRecovery(terminal.error) }
          : terminal,
      );
      observe({
        stage: generationAborted
          ? 'cancelled'
          : outcome.terminalEvent.type === 'done'
            ? 'complete'
            : 'failed',
        decision: prepared.request.decision,
      });
      stream.end();
    } catch (error) {
      const reason =
        generationAborted || isProviderAbort(error, options?.signal)
          ? 'aborted'
          : 'error';
      observe({ stage: reason === 'aborted' ? 'cancelled' : 'failed' });
      try {
        actions.persistState();
        persistenceCompleted = true;
      } catch {
        // Ignore: extension context may be stale after session teardown.
      }
      const response: AssistantMessage = {
        ...(partialMessage ?? createErrorMessage(model, '')),
        errorMessage: error instanceof Error ? error.message : String(error),
        stopReason: reason,
      };
      stream.push({
        type: 'error',
        reason,
        error: staleRouting ? withoutStaleRecovery(response) : response,
      });
      stream.end();
    } finally {
      if (!generationSucceeded) {
        discardLearning?.();
        discardAdvice?.();
      }
      try {
        actions.updateStatus();
      } catch {
        // UI teardown must not prevent cost and decision persistence.
      }
      if (!persistenceCompleted) {
        try {
          actions.persistState();
        } catch {
          // Ignore: extension context may be stale after session teardown.
        }
      }
    }
  })();
};

export const startRouterProviderStream = (input: RouterStreamInput): void => {
  const epoch = input.registrationEpoch ?? input.state.requestEpoch;
  const ownerSignal = input.state.ownerSignal;
  const isCurrent = () =>
    input.state.requestEpoch === epoch &&
    !ownerSignal?.aborted &&
    !input.registrationSignal?.aborted;
  const signal =
    ownerSignal && input.options?.signal
      ? AbortSignal.any([ownerSignal, input.options.signal])
      : (ownerSignal ?? input.options?.signal);
  const guard =
    signal?.aborted || !isCurrent() ? undefined : input.cache.beginStream();
  const isLatestStream = () => guard?.isLatest() ?? false;
  const canPublish = () => isCurrent() && isLatestStream();
  const guardedActions: ProviderStreamActions = {
    persistState: () => {
      if (canPublish()) input.actions.persistState();
    },
    recordDebugDecision: (decision) => {
      if (isCurrent()) input.actions.recordDebugDecision(decision);
    },
    updateStatus: () => {
      if (isCurrent()) input.actions.updateStatus();
    },
    syncPiThinkingLevel: (level) => {
      if (
        isCurrent() &&
        input.state.routerEnabled &&
        input.state.selectedProfile === input.model.id
      )
        input.actions.syncPiThinkingLevel(level);
    },
    beginRequest: (profile) => {
      const observe = canPublish()
        ? input.actions.beginRequest?.(profile)
        : undefined;
      return (event) => {
        if (canPublish()) observe?.(event);
      };
    },
  };
  const state: ProviderStreamState = {
    get reloadSignal() {
      return input.state.reloadSignal;
    },
    get currentModelRegistry() {
      return input.state.currentModelRegistry;
    },
    get currentConfig() {
      return input.state.currentConfig;
    },
    get lastExtensionContext() {
      return input.state.lastExtensionContext;
    },
    get pinnedTierByProfile() {
      return input.state.pinnedTierByProfile;
    },
    get thinkingByProfile() {
      return input.state.thinkingByProfile;
    },
    get engineRevision() {
      return input.state.engineRevision;
    },
    get takeQueuedEffort() {
      return input.state.takeQueuedEffort;
    },
    get engineOverride() {
      return input.state.engineOverride;
    },
    get modeOverride() {
      return input.state.modeOverride;
    },
    get selectedProfile() {
      return input.state.selectedProfile;
    },
    set selectedProfile(value) {
      if (isCurrent()) input.state.selectedProfile = value;
    },
    get routerEnabled() {
      return input.state.routerEnabled;
    },
    set routerEnabled(value) {
      if (isCurrent()) input.state.routerEnabled = value;
    },
    get lastDecision() {
      return input.state.lastDecision;
    },
    set lastDecision(value) {
      if (canPublish()) input.state.lastDecision = value;
    },
    get accumulatedCost() {
      return input.state.accumulatedCost;
    },
    set accumulatedCost(value) {
      if (isCurrent()) input.state.accumulatedCost = value;
    },
    ...(input.state.registryTimeoutMs !== undefined
      ? { registryTimeoutMs: input.state.registryTimeoutMs }
      : {}),
  };
  startStream({
    ...input,
    isCurrent,
    beginGeneration: () => guard?.beginGeneration(),
    isLatestStream,
    state,
    actions: guardedActions,
    options: { ...input.options, ...(signal ? { signal } : {}) },
  });
};

export const createErrorMessage = (
  model: Model<Api>,
  message: string,
): AssistantMessage => ({
  role: 'assistant',
  content: [],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'error',
  errorMessage: message,
  timestamp: Date.now(),
});
