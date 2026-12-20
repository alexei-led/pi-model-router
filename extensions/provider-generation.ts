import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  isRetryableAssistantError,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { extractTextFromContent, responseModelDiffers } from './context';
import { isThinkingLevel, parseCanonicalModelRef } from './domain';
import { observeGeneration, repriceTokens } from './economics';
import { knownAttemptCapacity, modelMetadata } from './model-metadata';
import {
  describeHold,
  observeDelegateFailure,
  type ProviderHolds,
} from './provider-failover';
import type { PreparedRouterRequest } from './provider-request';
import type { ProviderTurnCache } from './provider-turns';
import { currentPlanPairs, routeContextWindow, routeThinking } from './routing';
import type { Billing, RouterRequestObservation } from './types';

type GenerationRegistry = Pick<
  ExtensionContext['modelRegistry'],
  'find' | 'streamSimple'
>;

export interface GenerationInput {
  context: Context;
  options?: SimpleStreamOptions;
  stream: AssistantMessageEventStream;
  registry: GenerationRegistry;
  request: PreparedRouterRequest;
  cache: Pick<
    ProviderTurnCache,
    'hasAdvisedDecision' | 'rememberAdvisedDecision' | 'rememberContinuation'
  >;
  holds: ProviderHolds;
  onHold: (notice: string) => void;
  onCost: (cost: number) => void;
  onObservation: (event: RouterRequestObservation) => void;
  onAttemptTarget: (
    target: { provider: string; modelId: string },
    thinking: ThinkingLevel,
  ) => void;
}

export type GenerationOutcome =
  | {
      status: 'complete';
      generationSucceeded: boolean;
      generationAborted: boolean;
      terminalEvent: Extract<AssistantMessageEvent, { type: 'done' | 'error' }>;
    }
  | {
      status: 'failed';
      error: unknown;
      controlFailure: 'request' | 'exhausted' | undefined;
      generationSucceeded: false;
      generationAborted: boolean;
      partialMessage?: AssistantMessage;
    };

interface AttemptState {
  modelMismatch: boolean;
  contentReceived: boolean;
  usageReceived: boolean;
  terminalReceived: boolean;
  generationSucceeded: boolean;
  generationAborted: boolean;
  reportedCostUsd: number | undefined;
  terminalEvent?: Extract<AssistantMessageEvent, { type: 'done' | 'error' }>;
  partialMessage?: AssistantMessage;
}

interface DelegateAttemptInput {
  input: GenerationInput;
  target: { provider: string; modelId: string };
  targetModel: Model<Api>;
  billing: Billing | undefined;
  effortOverride: boolean;
  modelRef: string;
  index: number;
  routedTargetLabel: string;
  thinking: ThinkingLevel;
  context: Context;
  options: SimpleStreamOptions;
  attempts: number;
  reportedCostUsd: number | undefined;
}

type DelegateAttemptOutcome =
  | { status: 'terminal'; state: AttemptState }
  | { status: 'retry'; state: AttemptState; error: unknown }
  | { status: 'stop'; state: AttemptState; error: unknown };

interface AttemptEventProgress {
  terminal: boolean;
  error?: Error;
}

export const isProviderAbort = (error: unknown, signal?: AbortSignal) =>
  signal?.aborted === true ||
  (error instanceof Error && error.name === 'AbortError');

const estimateTokens = (text: string): number => Math.ceil(text.length / 3);

const truncateContext = (
  context: Context,
  limit: number,
  notificationIndices: readonly number[] = [],
): Context => {
  const { messages } = context;
  if (messages.length <= 1) return context;

  const systemTokens = context.systemPrompt
    ? estimateTokens(context.systemPrompt)
    : 0;
  const messageTokens = messages.map((message) =>
    estimateTokens(extractTextFromContent(message.content)),
  );
  const totalTokens =
    systemTokens + messageTokens.reduce((sum, tokens) => sum + tokens, 0);
  if (totalTokens <= limit) return context;

  const notifications = new Set(notificationIndices);
  let remaining = totalTokens;
  let nextRemovableIndex = 0;
  for (
    let index = 0;
    index < messages.length && remaining > limit;
    index += 1
  ) {
    if (messages[index]?.role !== 'user' || notifications.has(index)) continue;
    while (nextRemovableIndex < index) {
      const candidate = messages[nextRemovableIndex];
      if (candidate?.role !== 'system')
        remaining -= messageTokens[nextRemovableIndex] ?? 0;
      nextRemovableIndex += 1;
    }
  }
  const retained = messages.filter(
    (message, index) =>
      message.role === 'system' || index >= nextRemovableIndex,
  );
  return retained.length < messages.length
    ? { ...context, messages: retained }
    : context;
};

const capOutput = (
  options: SimpleStreamOptions,
  knownLimit: number | undefined,
) =>
  options.maxTokens !== undefined &&
  knownLimit !== undefined &&
  options.maxTokens > knownLimit
    ? { ...options, maxTokens: knownLimit }
    : options;

const estimateCost = (
  state: AttemptState,
  usage: AssistantMessage['usage'],
  target: Model<Api>,
) => {
  const cost = usage.cost.total;
  if (
    Number.isFinite(cost) &&
    cost >= 0 &&
    (cost > 0 || repriceTokens(target, usage) !== undefined)
  ) {
    state.reportedCostUsd =
      state.reportedCostUsd === undefined
        ? undefined
        : state.reportedCostUsd + cost;
    return cost;
  }
  state.reportedCostUsd = undefined;
  return undefined;
};

const updateDecisionForTarget = (
  decision: PreparedRouterRequest['decision'],
  target: DelegateAttemptInput['target'],
  modelRef: string,
  index: number,
  primaryModel: string,
  routedTargetLabel: string,
  thinking: ThinkingLevel,
): void => {
  decision.targetProvider = target.provider;
  decision.targetModelId = target.modelId;
  decision.targetLabel = modelRef;
  decision.thinking = thinking;
  decision.isFallback = index > 0 || modelRef !== primaryModel;
  if (modelRef !== routedTargetLabel && decision.reasonCode !== 'continuation')
    decision.reasonCode = 'fallback';
};

// A response ID is display evidence only. It must never become a route or a
// cache key, even if Pi also has that model in its catalog.
const registeredResponseId = (
  message: AssistantMessage,
  target: Model<Api>,
  registry: GenerationRegistry,
): string | undefined => {
  const id = message.responseModel;
  if (
    message.provider !== target.provider ||
    typeof id !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,255}$/.test(id)
  )
    return undefined;
  if (id === target.id) return target.id;
  try {
    const registered = registry.find(target.provider, id);
    return registered?.provider === target.provider && registered.id === id
      ? registered.id
      : undefined;
  } catch {
    // A lookup for attribution cannot turn a completed response into a retry.
    return undefined;
  }
};

const processAttemptEvent = (
  attempt: DelegateAttemptInput,
  state: AttemptState,
  event: AssistantMessageEvent,
  pendingEvents: AssistantMessageEvent[],
): AttemptEventProgress => {
  const { input, target, targetModel, context, attempts } = attempt;
  const { request, stream } = input;
  const decision = request.decision;
  if (event.type === 'error' && event.reason === 'aborted')
    state.generationAborted = true;

  if (event.type === 'done' || event.type === 'error') {
    state.usageReceived = true;
    const message = event.type === 'done' ? event.message : event.error;
    state.modelMismatch =
      message.provider !== target.provider ||
      message.model !== target.modelId ||
      responseModelDiffers(message);
    const { usage } = message;
    const cost = estimateCost(state, usage, targetModel);
    if (cost !== undefined) input.onCost(cost);
    updateDecisionForTarget(
      decision,
      target,
      attempt.modelRef,
      attempt.index,
      request.plan.config.model,
      attempt.routedTargetLabel,
      attempt.thinking,
    );
    decision.generation = observeGeneration({
      usage,
      target: targetModel,
      previous:
        request.priorAssistant &&
        request.priorAssistant.stopReason !== 'error' &&
        request.priorAssistant.stopReason !== 'aborted'
          ? input.registry.find(
              request.priorAssistant.provider,
              request.priorAssistant.model,
            )
          : undefined,
      contextTruncated: context.messages.length < input.context.messages.length,
      attempts,
      reportedCostUsd: state.reportedCostUsd,
    });
    if (decision.generation) {
      decision.generation.billing = attempt.billing;
      decision.generation.quotaHeld = request.quotaHeld;
      decision.generation.effortOverride = attempt.effortOverride;
      const reported = registeredResponseId(
        message,
        targetModel,
        input.registry,
      );
      if (reported !== undefined) decision.generation.reportedModel = reported;
      if (state.modelMismatch) decision.generation.modelMismatch = true;
      else {
        decision.generation.delegatedThinking = attempt.thinking;
        if (isThinkingLevel(message.thinkingLevel))
          decision.generation.messageThinking = message.thinkingLevel;
      }
      if (decision.generation.reportedCostUsd !== undefined)
        decision.generation.costSource = 'pi-usage-estimate';
      if (
        event.type === 'error' ||
        state.modelMismatch ||
        (request.priorAssistant && responseModelDiffers(request.priorAssistant))
      )
        decision.generation.shadow = undefined;
    }
  }

  if (input.options?.signal?.aborted) {
    state.generationAborted = true;
    return {
      terminal: false,
      error: new DOMException('Generation aborted', 'AbortError'),
    };
  }

  if (
    event.type === 'error' &&
    event.reason !== 'aborted' &&
    !state.contentReceived
  )
    return {
      terminal: false,
      error: new Error(
        errorMessageOf(event) || 'Model failed before sending content.',
      ),
    };

  if (isContentEvent(event)) {
    state.contentReceived = true;
    updateDecisionForTarget(
      decision,
      target,
      attempt.modelRef,
      attempt.index,
      request.plan.config.model,
      attempt.routedTargetLabel,
      attempt.thinking,
    );
  }
  if (event.type === 'done' || event.type === 'error') {
    state.terminalReceived = true;
    state.generationSucceeded =
      event.type === 'done' &&
      event.message.stopReason !== 'aborted' &&
      event.message.stopReason !== 'error';
    if (event.type === 'done' && event.message.stopReason === 'aborted')
      state.generationAborted = true;
    state.terminalEvent = event;
    updateDecisionForTarget(
      decision,
      target,
      attempt.modelRef,
      attempt.index,
      request.plan.config.model,
      attempt.routedTargetLabel,
      attempt.thinking,
    );
  }
  if (state.contentReceived || state.terminalReceived) {
    for (const pending of pendingEvents.splice(0)) stream.push(pending);
    if (!state.terminalReceived) stream.push(event);
    if ('partial' in event) state.partialMessage = event.partial;
  } else pendingEvents.push(event);
  return { terminal: state.terminalReceived };
};

const errorMessageOf = (event: AssistantMessageEvent): string | undefined =>
  event.type === 'error' &&
  event.error &&
  typeof event.error === 'object' &&
  'errorMessage' in event.error &&
  typeof event.error.errorMessage === 'string'
    ? event.error.errorMessage
    : undefined;

const isContentEvent = (event: AssistantMessageEvent): boolean =>
  event.type === 'text_end' ||
  event.type === 'thinking_end' ||
  event.type === 'text_delta' ||
  event.type === 'thinking_delta' ||
  event.type === 'toolcall_delta' ||
  event.type === 'toolcall_end';

const rememberCompletedTurn = (
  input: GenerationInput,
  message: AssistantMessage,
): void => {
  const turn = input.request.turn;
  if (!turn) return;
  if (
    !input.request.toolContinuation &&
    // Keep initial advice unshifted: a same-turn replay applies the control to it once.
    !input.request.decision.promptControl &&
    input.cache.hasAdvisedDecision(turn)
  )
    input.cache.rememberAdvisedDecision(
      turn,
      input.request.decision,
      input.request.policy,
      input.request.config,
      input.request.plan,
    );
  input.cache.rememberContinuation({
    plan: input.request.plan,
    turn,
    policy: input.request.policy,
    branch: input.request.branch,
    decision: input.request.decision,
    config: input.request.config,
    toolCalls: new Set(
      message.content.flatMap((entry) =>
        entry.type === 'toolCall' ? [entry.id] : [],
      ),
    ),
  });
};

const completeGeneration = (
  input: GenerationInput,
  target: Model<Api>,
  message: AssistantMessage,
): void => {
  const { request } = input;
  // The old policy identifies the physical reply but cannot authorize learning.
  const record = request.canRecordCompletion();
  if (record) rememberCompletedTurn(input, message);
  if (record && request.current()) request.complete(target, message);
  else request.discard();
};

// Observed failure belongs to a still-live exact delegate, not to fresh advice.
const matchesCurrentTarget = (
  registry: GenerationRegistry,
  target: Pick<Model<Api>, 'provider' | 'id' | 'api' | 'baseUrl'>,
) => {
  try {
    const live = registry.find(target.provider, target.id);
    return (
      live?.provider === target.provider &&
      live.id === target.id &&
      live.api === target.api &&
      live.baseUrl === target.baseUrl
    );
  } catch {
    return false;
  }
};

const runDelegateAttempt = async (
  attempt: DelegateAttemptInput,
): Promise<DelegateAttemptOutcome> => {
  const state: AttemptState = {
    modelMismatch: false,
    contentReceived: false,
    usageReceived: false,
    terminalReceived: false,
    generationSucceeded: false,
    generationAborted: false,
    reportedCostUsd: attempt.reportedCostUsd,
  };
  const pendingEvents: AssistantMessageEvent[] = [];
  const { input, targetModel, modelRef, options } = attempt;
  const evidence = observeDelegateFailure(
    targetModel.api,
    options,
    input.holds.now,
  );
  const startedAt = input.holds.now();
  // Keep endpoint identity local to this dispatch; it is not an account key.
  const { provider, id, api, baseUrl } = targetModel;
  const dispatched = { provider, id, api, baseUrl };
  const currentAttempt = () =>
    matchesCurrentTarget(input.registry, dispatched) &&
    input.request.canDispatchAttempt();
  const failure = (error: unknown) => {
    const classified = evidence.classify(error);
    const hold = currentAttempt()
      ? input.holds.record(input.request.config, modelRef, classified)
      : undefined;
    if (hold) input.onHold(`${hold.scope}: ${describeHold(hold)}`);
    return { hold, requestError: classified.kind === 'request' };
  };
  try {
    options.signal?.throwIfAborted();
    const generationStarted = performance.now();
    const delegatedStream = attempt.input.registry.streamSimple(
      attempt.targetModel,
      attempt.context,
      evidence.options,
    );
    for await (const event of delegatedStream) {
      const progress = processAttemptEvent(
        attempt,
        state,
        event,
        pendingEvents,
      );
      if (progress.error) throw progress.error;
      if (progress.terminal) break;
    }
    if (!state.terminalReceived)
      throw new Error('Provider stream ended without a terminal event.');
    const generationDurationMs = performance.now() - generationStarted;
    if (
      targetModel.api !== 'pi-virtual' &&
      state.generationSucceeded &&
      !state.generationAborted &&
      !state.modelMismatch &&
      attempt.attempts === 1 &&
      !options.signal?.aborted &&
      input.request.canRecordCompletion() &&
      input.request.decision.generation &&
      Number.isFinite(generationDurationMs) &&
      generationDurationMs >= 0
    )
      input.request.decision.generation.generationDurationMs =
        generationDurationMs;
    if (!state.generationAborted) {
      if (state.terminalEvent?.type === 'error') {
        const { hold } = failure(errorMessageOf(state.terminalEvent));
        if (hold || isRetryableAssistantError(state.terminalEvent.error)) {
          // Do not pass retry-triggering provider text to Pi after content.
          state.terminalEvent = {
            ...state.terminalEvent,
            error: {
              ...state.terminalEvent.error,
              errorMessage: hold
                ? `Response stopped: ${describeHold(hold)}.`
                : 'Response stopped after output. Retry manually if needed.',
            },
          };
        }
      } else if (
        state.generationSucceeded &&
        !state.modelMismatch &&
        currentAttempt()
      )
        input.holds.success(modelRef, startedAt, input.request.config);
    }
    return { status: 'terminal', state };
  } catch (error) {
    if (state.generationAborted || isProviderAbort(error, options.signal)) {
      state.generationAborted = true;
      return { status: 'stop', state, error };
    }
    const { hold, requestError } = failure(error);
    const reported = hold
      ? new Error(`Model ${hold.scope}: ${describeHold(hold)}.`)
      : error;
    const partialMessage = state.partialMessage;
    if (
      partialMessage &&
      !hold &&
      isRetryableAssistantError({
        ...partialMessage,
        stopReason: 'error',
        errorMessage: error instanceof Error ? error.message : '',
      })
    )
      return {
        status: 'stop',
        state,
        error: new Error(
          'Response stopped after output. Retry manually if needed.',
        ),
      };
    if (state.contentReceived || requestError)
      return { status: 'stop', state, error: reported };
    return { status: 'retry', state, error: reported };
  }
};

const failureOutcome = (
  error: unknown,
  generationAborted: boolean,
  controlFailure?: 'request' | 'exhausted',
  partialMessage?: AssistantMessage,
): GenerationOutcome => ({
  status: 'failed',
  error,
  controlFailure,
  generationSucceeded: false,
  generationAborted,
  ...(partialMessage ? { partialMessage } : {}),
});

const supersededOutcome = () =>
  failureOutcome(
    new DOMException('Router request superseded', 'AbortError'),
    true,
  );

const exhaustedError = (blocked: ReadonlySet<string>, lastError: unknown) => {
  if (blocked.size)
    return new Error(
      `No configured model could complete. On hold: ${[...blocked].join('; ')}.`,
    );
  if (lastError instanceof Error) return lastError;
  return new Error(
    typeof lastError === 'string'
      ? lastError
      : 'Failed to delegate to any model in the chain.',
  );
};

export const runGenerationAttempts = async (
  input: GenerationInput,
): Promise<GenerationOutcome> => {
  const request = input.request;
  const { decision, toolContinuation, priorAssistant } = request;
  let generationSucceeded = false;
  let generationAborted = false;

  try {
    const routedTargetLabel = decision.targetLabel;
    const modelsToTry = [
      decision.targetLabel,
      ...request.plan.attempts
        .filter((pair) => request.plan.config.fallbacks?.includes(pair.model))
        .map((pair) => pair.model),
    ].filter((ref, index, refs) => refs.indexOf(ref) === index);
    let lastError: unknown;
    const blocked = new Set<string>();
    let success = false;
    let attempts = 0;
    // Reauthorize the frozen chain, not the advice, after actual dispatch.
    const canAttempt = () =>
      attempts ? request.canDispatchAttempt() : request.current();
    let reportedCostUsd: number | undefined = 0;
    let completedTarget: Model<Api> | undefined;
    let terminalEvent:
      | Extract<AssistantMessageEvent, { type: 'done' | 'error' }>
      | undefined;

    for (const [index, modelRef] of modelsToTry.entries()) {
      input.options?.signal?.throwIfAborted();
      const { provider, modelId } = parseCanonicalModelRef(modelRef);
      if (provider === 'router') continue;
      const targetModel = input.registry.find(provider, modelId);
      if (
        !targetModel ||
        targetModel.provider !== provider ||
        targetModel.id !== modelId
      ) {
        lastError = new Error(`Routed model not found: ${provider}/${modelId}`);
        continue;
      }

      try {
        const targetLimit = routeContextWindow(
          request.plan.config,
          modelRef,
          targetModel.contextWindow,
        );
        // The advertised window may now be exactly the fallback window. Keep
        // the physical bound even when Pi did not compact the logical context.
        const effectiveContext = truncateContext(
          input.context,
          targetLimit,
          input.request.notificationIndices,
        );

        const pair = currentPlanPairs(
          request.plan,
          (targetProvider, targetId) =>
            input.registry.find(targetProvider, targetId),
          request.imageAttached,
        ).find(
          (candidate) =>
            candidate.tier === decision.tier && candidate.model === modelRef,
        );
        if (!pair)
          throw new Error(
            'Routed model capabilities or thinking are unsupported.',
          );
        if (
          toolContinuation &&
          priorAssistant &&
          request.mustContinueGoogle &&
          (provider !== priorAssistant.provider ||
            modelId !== priorAssistant.model)
        )
          throw new Error('No compatible route for Google tool continuation.');

        const hold = input.holds.lookup(request.config, modelRef);
        if (hold) {
          if (hold.kind === 'quota') {
            request.quotaHeld = true;
            if (decision.generation) decision.generation.quotaHeld = true;
          }
          blocked.add(`${hold.scope}: ${describeHold(hold)}`);
          continue;
        }

        const delegatedReasoning: SimpleStreamOptions['reasoning'] =
          pair.thinking !== 'off' ? pair.thinking : undefined;
        input.onAttemptTarget({ provider, modelId }, pair.thinking);
        const {
          reasoning: _piReasoning,
          apiKey: _routerKey,
          headers: _routerHeaders,
          env: _routerEnv,
          ...delegationOptions
        } = input.options ?? {};
        const delegatedOptions: SimpleStreamOptions = {
          ...delegationOptions,
          ...(delegatedReasoning ? { reasoning: delegatedReasoning } : {}),
        };
        input.onObservation({
          stage: 'generating',
          decision: {
            ...decision,
            targetProvider: provider,
            targetModelId: modelId,
            targetLabel: modelRef,
            thinking: pair.thinking,
            isFallback: index > 0 || modelRef !== request.plan.config.model,
          },
        });
        input.options?.signal?.throwIfAborted();
        // Synchronous host observers above may have invalidated the live target.
        const live = input.registry.find(provider, modelId);
        if (
          !live ||
          live.provider !== provider ||
          live.id !== modelId ||
          routeThinking(pair, () => live, request.imageAttached) !==
            pair.thinking ||
          routeContextWindow(
            request.plan.config,
            modelRef,
            live.contextWindow,
          ) < targetLimit ||
          !request.admitAttempt(pair, live)
        )
          throw new Error(
            'Generation attempt rejected by current route policy.',
          );
        if (!canAttempt()) return supersededOutcome();
        attempts += 1;
        const attempt = await runDelegateAttempt({
          input,
          target: { provider, modelId },
          targetModel: live,
          billing: modelMetadata(request.config, modelRef)?.billing,
          effortOverride: request.thinkingOverrides?.[pair.tier] !== undefined,
          modelRef,
          index,
          routedTargetLabel,
          thinking: pair.thinking,
          context: effectiveContext,
          options: capOutput(
            delegatedOptions,
            knownAttemptCapacity(
              request.plan.config,
              modelRef,
              'maxTokens',
              live.maxTokens,
            ),
          ),
          attempts,
          reportedCostUsd,
        });
        reportedCostUsd = attempt.state.reportedCostUsd;
        generationAborted ||= attempt.state.generationAborted;
        if (attempt.status !== 'terminal' && !attempt.state.usageReceived) {
          reportedCostUsd = undefined;
          if (decision.generation) {
            decision.generation.attempts = attempts;
            decision.generation.reportedCostUsd = undefined;
            decision.generation.costSource = undefined;
            decision.generation.shadow = undefined;
          }
        }
        if (attempt.status === 'stop')
          return failureOutcome(
            attempt.error,
            generationAborted,
            attempt.state.contentReceived ? undefined : 'request',
            attempt.state.partialMessage,
          );
        if (attempt.status === 'retry') {
          lastError = attempt.error;
          continue;
        }
        generationSucceeded = attempt.state.generationSucceeded;
        terminalEvent = attempt.state.terminalEvent;
        completedTarget = live;
        success = true;
        break;
      } catch (error) {
        if (isProviderAbort(error, input.options?.signal))
          return failureOutcome(error, true);
        lastError = error;
      }
    }

    if (!success) {
      if (!canAttempt()) return supersededOutcome();
      return failureOutcome(
        exhaustedError(blocked, lastError),
        generationAborted,
        attempts && !blocked.size ? 'exhausted' : undefined,
      );
    }
    if (!terminalEvent)
      return failureOutcome(
        new Error('Provider stream ended without a terminal event.'),
        generationAborted,
      );
    if (
      generationSucceeded &&
      terminalEvent.type === 'done' &&
      completedTarget &&
      !input.options?.signal?.aborted
    )
      completeGeneration(input, completedTarget, terminalEvent.message);
    else if (generationSucceeded) request.discard();
    return {
      status: 'complete',
      generationSucceeded,
      generationAborted,
      terminalEvent,
    };
  } catch (error) {
    return failureOutcome(
      error,
      generationAborted || isProviderAbort(error, input.options?.signal),
    );
  }
};
