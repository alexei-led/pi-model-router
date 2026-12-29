import { createHash } from 'node:crypto';
import type {
  Api,
  AssistantMessage,
  CacheRetention,
  Context,
  Model,
  UserMessage,
} from '@earendil-works/pi-ai';
import {
  calculateContextTokens,
  type ExtensionContext,
  estimateTokens as estimateMessageTokens,
} from '@earendil-works/pi-coding-agent';
import { createCandidate, selectedAdviceConfidence } from './choice';
import { runClassifierDetailed } from './classifier';
import { advisorForProfile } from './config';
import { DEFAULT_CLASSIFIER_TIMEOUT_MS } from './constants';
import {
  currentGoalExcerpt,
  extractTextFromContent,
  hasImageAttachment,
  promptControlUser,
  responseModelDiffers,
} from './context';
import { isRouterTier, parseCanonicalModelRef } from './domain';
import { usesOneHourWrites } from './economics/cache';
import type { EffortClaim } from './effort-queue';
import { type EscalationState, updateEscalation } from './escalation';
import { effectivePolicy } from './modes';
import type { ClassifierCircuitScope } from './privacy/classifier-circuit';
import { promptKeyword, promptTierPlan } from './prompt-controls';
import {
  createRequestEconomics,
  type RequestEconomics,
} from './provider-economics';
import { bindEngine, type SelectedRoute } from './provider-engine';
import type { ProviderHolds } from './provider-failover';
import { opaqueId } from './provider-learning';
import {
  type ControlClaim,
  createClassifierFlightKey,
  type GoalScope,
  type ProviderTurnCache,
  type ReviewStamp,
  waitForAbortable,
} from './provider-turns';
import {
  activityForPlan,
  buildRouteMatrix,
  currentPlanPairs,
  decisionForPair,
  planBehaviorKey,
  planForActivity,
  type RouteMatrix,
  retainPlanAttempts,
  selectBaselinePlan,
  stepPlanEffort,
  withRetainedPlan,
} from './routing';
import { evaluateSwitch } from './switch-policy';
import type {
  ClassifierRequest,
  ClassifierResult,
  GenerationDiagnostics,
  PromptControl,
  ResolvedMode,
  RoutePair,
  RoutePlan,
  RouterConfig,
  RouterProfile,
  RouterThinkingByTier,
  RouterTier,
  RoutingDecision,
  RoutingEngine,
} from './types';
import { ROUTER_TIERS } from './types';

type RoutingRegistry = Pick<
  ExtensionContext['modelRegistry'],
  'find' | 'findOfType' | 'classify'
>;

export interface RouterRequestIdentity {
  turn?: string;
  previousTurn?: string;
  owner?: string;
  branch: string[];
}

export type RequestScope = 'policy' | 'attempt' | 'completion';

export interface PreparedRouterRequest {
  onControlFailure?: ControlClaim['onControlFailure'] | undefined;
  quotaHeld: boolean;
  admitAttempt: (pair: RoutePair, model: Model<Api>) => boolean;
  current: () => boolean;
  canDispatchAttempt: () => boolean;
  canRecordCompletion: () => boolean;
  complete: (model: Model<Api>, message: AssistantMessage) => void;
  discard: () => void;
  notificationIndices?: readonly number[] | undefined;
  plan: RoutePlan;
  decision: RoutingDecision;
  profile: RouterProfile;
  turn?: string;
  branch: string[];
  policy: string;
  config: RouterConfig;
  toolContinuation: boolean;
  priorAssistant?: AssistantMessage;
  mustContinueGoogle: boolean;
  imageAttached: boolean;
  thinkingOverrides?: RouterThinkingByTier;
}

interface RequestRouteInput {
  holds?: ProviderHolds;
  cacheRetention?: CacheRetention | undefined;
  getCurrentEngine?: () => RoutingEngine;
  engineRevision?: number | undefined;
  getControlUser?: () => ReturnType<typeof promptControlUser>;
  takeQueuedEffort?: (user: UserMessage) => EffortClaim;
  profileName: string;
  profile: RouterProfile;
  config: RouterConfig;
  getCurrentConfig: () => RouterConfig;
  isNativeRequestCurrent?: (scope?: RequestScope) => boolean;
  context: Context;
  notificationIndices?: readonly number[] | undefined;
  unmarkedIntercom?: boolean;
  classifierEvidence?:
    | Pick<ClassifierRequest, 'context' | 'notificationIndices'>
    | undefined;
  registry: RoutingRegistry;
  identity: RouterRequestIdentity;
  pinnedTier?: RouterTier;
  thinkingOverrides?: RouterThinkingByTier;
  /** Mode in effect when the request started. */
  mode: ResolvedMode;
  /** Live mode; a change while advice is in flight rejects that advice. */
  getCurrentMode: () => ResolvedMode;
  accumulatedCost: number;
  lastDecision: RoutingDecision | undefined;
  signal?: AbortSignal | undefined;
  generationSignal?: AbortSignal | undefined;
  cache: ProviderTurnCache;
  goalScope?: GoalScope | undefined;
  onReview?: ((decision: RoutingDecision) => void) | undefined;
  recordReplay?: ((decision: RoutingDecision) => void) | undefined;
}

const routingContext = (input: RequestRouteInput): Context => {
  if (!input.notificationIndices?.length) return input.context;
  const notifications = new Set(input.notificationIndices);
  return {
    ...input.context,
    messages: input.context.messages.filter(
      (_message, index) => !notifications.has(index),
    ),
  };
};

export const createRouterRequestIdentity = (
  context: Context,
  sessionId: string | undefined,
  branch: readonly string[],
  owner?: string,
): RouterRequestIdentity => {
  const lastUserIndex = context.messages.findLastIndex(
    (entry) => entry.role === 'user',
  );
  const hashTurn = (index: number): string | undefined => {
    const user = context.messages[index];
    return user?.role === 'user' && user.timestamp > 0
      ? createHash('sha256')
          .update(
            JSON.stringify([sessionId, context.messages.slice(0, index + 1)]),
          )
          .digest('hex')
      : undefined;
  };
  const turn = hashTurn(lastUserIndex);
  const previousIndex = context.messages
    .slice(0, lastUserIndex)
    .findLastIndex((entry) => entry.role === 'user');
  const previousTurn = hashTurn(previousIndex);
  return {
    ...(turn ? { turn } : {}),
    ...(previousTurn ? { previousTurn } : {}),
    ...(owner ? { owner } : {}),
    branch: [...branch],
  };
};

export const estimateRequestTokens = (context: Context): number => {
  const system = context.systemPrompt
    ? Math.ceil(context.systemPrompt.length / 4)
    : 0;
  const sizes = context.messages.map((message) =>
    estimateMessageTokens(message),
  );
  const text = system + sizes.reduce((sum, size) => sum + size, 0);
  const index = context.messages.findLastIndex(
    (message) =>
      message.role === 'assistant' &&
      message.stopReason !== 'error' &&
      message.stopReason !== 'aborted' &&
      calculateContextTokens(message.usage) > 0,
  );
  const last = context.messages[index];
  if (last?.role !== 'assistant') return text;
  const later = sizes.slice(index + 1).reduce((sum, size) => sum + size, 0);
  return Math.max(text, calculateContextTokens(last.usage) + later);
};

export const requiresGoogleContinuation = (
  message: AssistantMessage,
): boolean =>
  (message.api === 'google-generative-ai' ||
    message.api === 'google-vertex' ||
    message.api === 'google-gemini-cli') &&
  message.content.some(
    (entry) =>
      entry.type === 'thinking' ||
      (entry.type === 'toolCall' && !!entry.thoughtSignature) ||
      (entry.type === 'text' && !!entry.textSignature),
  );

const modeFields = (
  input: RequestRouteInput,
  plan: RoutePlan,
): Pick<
  RoutingDecision,
  'mode' | 'modeSource' | 'modeLever' | 'modeSourceTier' | 'costRecovery'
> =>
  plan.mode
    ? {
        mode: plan.mode.mode,
        modeSource: [input.mode, input.getCurrentMode()].find(
          (entry) => entry.mode === plan.mode?.mode,
        )?.source,
        modeLever: plan.mode.lever,
        modeSourceTier: plan.mode.sourceTier,
        ...(plan.mode.recovery ? { costRecovery: true } : {}),
      }
    : {};

const decisionForPlan = (
  input: RequestRouteInput,
  plan: RoutePlan,
  reason: RoutingDecision['reasonCode'],
  pair: RoutePair = plan.attempts[0],
): RoutingDecision => ({
  ...decisionForPair(input.profileName, pair, reason),
  routeCell: plan.cell,
  ...modeFields(input, plan),
});

const branchExtends = (
  ancestor: readonly string[],
  branch: readonly string[],
): boolean =>
  ancestor.length > 0 &&
  branch.length > 0 &&
  branch.every((id) => typeof id === 'string' && id.length > 0) &&
  ancestor.every(
    (id, index) =>
      typeof id === 'string' && id.length > 0 && branch[index] === id,
  );

const recoveryScopeMatches = (
  state: EscalationState,
  input: RequestRouteInput,
  policy: string,
): boolean => {
  const scope = state.recoveryScope;
  return (
    !!scope &&
    scope.config === input.config &&
    scope.policy === policy &&
    input.getCurrentMode().mode === 'cost' &&
    branchExtends(scope.branch, input.identity.branch)
  );
};

/** Holds can remove or restore attempts. Never pick up a new retry or effort. */
const continuationPlan = (
  input: RequestRouteInput,
  matrix: RouteMatrix,
  record: SelectedRoute,
  imageAttached: boolean,
) => {
  const previous = record.plan;
  const source = matrix.plans.find(
    (plan) => plan.tier === previous.tier && plan.cell === previous.cell,
  );
  if (!source) return;
  if (source.id === (previous.sourcePlanId ?? previous.id)) return previous;
  if (
    !input.holds ||
    JSON.stringify(source.config) !== JSON.stringify(previous.config)
  )
    return;
  const remaining = previous.attempts.filter(
    (pair) => !input.holds?.lookup(input.config, pair.model),
  );
  const control = record.decision.promptControl;
  const keyword = control?.keyword;
  const current =
    control?.outcome === 'applied' &&
    (keyword === 'morethink' || keyword === 'lessthink')
      ? stepPlanEffort(
          source,
          (provider, id) => input.registry.find(provider, id),
          imageAttached,
          keyword === 'morethink' ? 'up' : 'down',
        )
      : source;
  // A released hold can widen the matrix, not the running turn's retry list.
  const retained = retainPlanAttempts(
    current,
    new Set(remaining.map((pair) => pair.model)),
  );
  return JSON.stringify(remaining) === JSON.stringify(retained?.attempts)
    ? retained
    : undefined;
};

const canReuseContinuation = (
  input: RequestRouteInput,
  matrix: RouteMatrix,
  policy: string,
  assistant: AssistantMessage | undefined,
  imageAttached: boolean,
): SelectedRoute | undefined => {
  const turn = input.identity.turn;
  const record = turn ? input.cache.continuationFor(turn) : undefined;
  const plan = record && continuationPlan(input, matrix, record, imageAttached);
  if (
    !record ||
    !assistant ||
    record.policy !== policy ||
    record.config !== input.config ||
    record.decision.profile !== input.profileName ||
    !branchExtends(record.branch, input.identity.branch) ||
    assistant.provider !== record.decision.targetProvider ||
    assistant.model !== record.decision.targetModelId ||
    !plan ||
    !(
      plan.sourcePlanId
        ? currentPlanPairs(
            plan,
            (provider, id) => input.registry.find(provider, id),
            imageAttached,
          )
        : plan.attempts
    ).some(
      (pair) =>
        pair.model === record.decision.targetLabel &&
        pair.thinking === record.decision.thinking,
    )
  )
    return undefined;
  const index = routingContext(input).messages.lastIndexOf(assistant);
  const results = routingContext(input)
    .messages.slice(index + 1)
    .filter((entry) => entry.role === 'toolResult');
  if (
    !results.length ||
    !results.every(
      (result) =>
        record.toolCalls.has(result.toolCallId) &&
        assistant.content.some(
          (part) => part.type === 'toolCall' && part.id === result.toolCallId,
        ),
    )
  )
    return undefined;
  return {
    plan,
    decision: {
      ...record.decision,
      reasonCode: 'continuation',
      reuse: 'continuation',
      isClassifier: undefined,
      routingLatencyMs: undefined,
      errorClass: undefined,
      proposedRoute: undefined,
      switchCost: undefined,
      adviceSource: undefined,
      timestamp: Date.now(),
    },
  };
};

const baselineRoute = (
  input: RequestRouteInput,
  matrix: RouteMatrix,
  toolContinuation: boolean,
): SelectedRoute => {
  const budget =
    input.config.maxSessionBudget !== undefined &&
    input.accumulatedCost >= input.config.maxSessionBudget;
  const baseline = selectBaselinePlan(
    input.profileName,
    input.profile,
    matrix,
    input.pinnedTier,
    budget,
  );
  const decision = decisionForPlan(input, baseline.plan, baseline.reasonCode);
  decision.isBudgetForced = baseline.isBudgetForced;
  decision.advisor = input.config.advisor?.enabled ? 'bypassed' : 'none';
  if (input.config.advisor?.enabled)
    decision.bypassReason = input.pinnedTier
      ? 'pinned'
      : budget
        ? 'budget'
        : toolContinuation
          ? 'tool-continuation'
          : !input.identity.turn
            ? 'no-user-turn'
            : input.cache.hasAdvisedDecision(input.identity.turn)
              ? 'turn-advised'
              : undefined;
  return { decision, plan: baseline.plan };
};

const reviewCandidates = (matrix: RouteMatrix) => {
  const candidates = matrix.representatives.map((plan) =>
    createCandidate(plan.attempts[0]),
  );
  const activityCandidates = matrix.meaningfulActivities
    ? matrix.plans.flatMap((plan) =>
        plan.cell
          ? [
              {
                activity: plan.cell,
                candidate: createCandidate(plan.attempts[0]),
              },
            ]
          : [],
      )
    : undefined;
  return { candidates, activityCandidates };
};

const classifierScope = (input: RequestRouteInput): ClassifierCircuitScope => {
  const { config, profileName, profile } = input;
  const settings = () =>
    JSON.stringify([
      config.advisor,
      profile,
      input.getCurrentEngine?.() ?? profile.engine,
      config.models,
      config.activityRouting,
      effectivePolicy(config, input.mode.mode, profile),
    ]);
  const authorization = settings();
  return {
    breaker: input.cache.classifierCircuit,
    config,
    profileName,
    // A shared flight owns its signal; cancelling one waiter must not invalidate the others.
    isCurrent: () =>
      input.isNativeRequestCurrent?.() !== false &&
      input.getCurrentConfig() === config &&
      input.getCurrentMode().mode === input.mode.mode &&
      config.profiles[profileName] === profile &&
      authorization === settings(),
  };
};

const evidenceFor = (input: RequestRouteInput) =>
  input.classifierEvidence ?? {
    context: input.context,
    notificationIndices: input.notificationIndices,
  };

const runBackgroundReview = async (
  input: RequestRouteInput,
  matrix: RouteMatrix,
  incumbentTier: RouterTier,
  signal: AbortSignal,
): Promise<ClassifierResult> => {
  const advisor = input.config.advisor;
  if (
    !advisor?.enabled ||
    !input.profile.advisor?.models.includes(advisor.model)
  )
    throw new Error('Background review is not authorized.');
  const { candidates, activityCandidates } = reviewCandidates(matrix);
  const routingDeadline =
    performance.now() + (advisor.timeoutMs ?? DEFAULT_CLASSIFIER_TIMEOUT_MS);
  const request: ClassifierRequest = {
    ...evidenceFor(input),
    ...(activityCandidates
      ? {
          ...((input.goalScope?.current ?? input.goalScope?.previous)
            ? {
                activeGoal:
                  input.goalScope?.current ?? input.goalScope?.previous,
              }
            : {}),
          askContinuity: !input.goalScope?.current,
        }
      : {}),
    candidates,
    ...(activityCandidates
      ? { activityCandidates, askRoute: candidates.length > 1 }
      : {}),
    profile: input.profile.advisor,
    // A review's abstention is evidence to stay, not to return to the new-task baseline.
    baselineTier: incumbentTier,
    routingDeadline,
    signal,
  };
  const circuit = classifierScope(input);
  const result = await runClassifierDetailed(advisor, request, input.registry, {
    circuit,
  });
  if (!circuit.isCurrent())
    return {
      diagnostics: { ...result.diagnostics, outcome: 'cancelled' },
    };
  return result;
};

const reviewStamp = (
  input: RequestRouteInput,
  matrix: RouteMatrix,
  selected: SelectedRoute,
  policy: string,
  requestCount: number,
): ReviewStamp => ({
  contextLength: input.context.messages.length,
  contextDigest: createHash('sha256')
    .update(JSON.stringify(input.context.messages))
    .digest('hex'),
  prefixDigest: (length) =>
    createHash('sha256')
      .update(JSON.stringify(input.context.messages.slice(0, length)))
      .digest('hex'),
  identity: JSON.stringify([
    policy,
    selected.plan.id,
    selected.decision.targetLabel,
    selected.decision.thinking,
    selected.decision.activityPreference,
    matrix.plans.map((plan) => plan.id),
    input.goalScope?.current
      ? createHash('sha256')
          .update(JSON.stringify(input.goalScope.current))
          .digest('hex')
      : undefined,
  ]),
  branch: input.identity.branch,
  requestCount,
  ...(input.signal ? { signal: input.signal } : {}),
});

const scheduleBackgroundReview = (
  input: RequestRouteInput,
  matrix: RouteMatrix,
  selected: SelectedRoute,
  policy: string,
  requestCount: number,
  validContinuation: boolean,
): void => {
  const turn = input.identity.turn;
  const advisor = input.config.advisor;
  const reviewEvery = advisor?.reviewEveryRequests ?? 0;
  const budget =
    input.config.maxSessionBudget !== undefined &&
    input.accumulatedCost >= input.config.maxSessionBudget;
  const { candidates, activityCandidates } = reviewCandidates(matrix);
  if (
    !turn ||
    !validContinuation ||
    selected.decision.promptControl ||
    !routingContext(input).messages.length ||
    input.pinnedTier ||
    budget ||
    !advisor?.enabled ||
    !input.profile.advisor?.models.includes(advisor.model) ||
    reviewEvery === 0 ||
    requestCount % reviewEvery !== 0 ||
    (candidates.length <= 1 && !activityCandidates) ||
    (matrix.meaningfulActivities &&
      new Set(matrix.plans.map(planBehaviorKey)).size <= 1)
  )
    return;
  const record = decisionForPlan(input, selected.plan, 'classifier');
  input.cache.startReview(
    turn,
    reviewStamp(input, matrix, selected, policy, requestCount),
    async (signal) => {
      const result = await runBackgroundReview(
        input,
        matrix,
        selected.plan.tier,
        signal,
      );
      input.onReview?.({
        ...record,
        reviewOnly: true,
        adviceSource: 'review',
        advisor: result.advice ? 'classifier' : 'classifier-fallback',
        classification: result.diagnostics,
        timestamp: Date.now(),
      });
      return result;
    },
  );
};

const initialControl = (
  input: RequestRouteInput,
  user: UserMessage,
): Omit<PromptControl, 'outcome'> | undefined => {
  const direction = input.takeQueuedEffort?.(user);
  if (direction === 'pre-queue') return;
  const explicit = promptKeyword(extractTextFromContent(user.content));
  if (!explicit && !direction) return;
  return {
    keyword: explicit ?? (direction === 'up' ? 'morethink' : 'lessthink'),
    ...(direction ? { source: explicit ? 'keyword-over-queue' : 'queue' } : {}),
  };
};

/** Claim only after cancellable advice. A filtered notification never opens a user turn. */
const applyUserControl = (
  input: RequestRouteInput,
  selected: SelectedRoute,
  matrix: RouteMatrix,
  budget: boolean,
  imageAttached: boolean,
  recovery: boolean,
): SelectedRoute & Pick<PreparedRouterRequest, 'onControlFailure'> => {
  const { turn, owner, branch } = input.identity;
  if (
    !turn ||
    input.context.messages.at(-1)?.role !== 'user' ||
    input.isNativeRequestCurrent?.() === false ||
    input.getCurrentConfig() !== input.config ||
    input.config.profiles[input.profileName] !== input.profile
  )
    return selected;
  const control = input.getControlUser
    ? input.getControlUser()
    : promptControlUser(input.context, [], input.notificationIndices);
  if (!control) return selected;
  const { user, entryId, omitted } = control;
  if (entryId && !branch.includes(entryId)) return selected;
  if (
    omitted &&
    (!owner || !entryId || omitted.message.model !== input.profileName)
  )
    return selected;
  const claim =
    owner && entryId
      ? input.cache.claimControlUser({
          owner,
          entryId,
          tailId: control.tailId ?? entryId,
          branch,
          config: input.config,
          profile: input.profile,
          omitted,
        })
      : undefined;
  if (claim === false) return selected;
  const intent = claim?.retry ?? initialControl(input, user);
  if (!intent) return selected;
  const { keyword } = intent;
  const retain = (outcome: PromptControl['outcome']) => ({
    ...selected,
    onControlFailure: claim?.onControlFailure,
    decision: { ...selected.decision, promptControl: { ...intent, outcome } },
  });
  if (input.pinnedTier) return retain('pinned');
  if (budget) return retain('budget');
  if (
    (intent.source === 'queue' && recovery) ||
    selected.plan.mode?.recovery ||
    input.getCurrentConfig() !== input.config ||
    input.getCurrentMode().mode !== input.mode.mode
  )
    return retain('safeguard');
  const preference = selected.decision.activityPreference;
  const effort = keyword === 'morethink' || keyword === 'lessthink';
  if (effort && input.thinkingOverrides?.[selected.plan.tier])
    return retain('effort-override');
  const plan = effort
    ? stepPlanEffort(
        selected.plan,
        (provider, id) => input.registry.find(provider, id),
        imageAttached,
        keyword === 'morethink' ? 'up' : 'down',
      )
    : promptTierPlan(keyword, selected.plan.tier, (tier) =>
        planForActivity(
          input.profile,
          matrix,
          tier,
          preference ?? selected.decision.activity ?? selected.plan.cell,
          preference !== undefined,
        ),
      );
  if (!plan || plan === selected.plan)
    return retain(effort ? 'no-supported-effort' : 'no-eligible-tier');
  return {
    plan,
    onControlFailure: claim?.onControlFailure,
    decision: {
      ...selected.decision,
      mode: undefined,
      modeSource: undefined,
      modeLever: undefined,
      modeSourceTier: undefined,
      costRecovery: undefined,
      ...decisionForPlan(input, plan, selected.decision.reasonCode),
      activity: activityForPlan(selected.decision, plan),
      promptControl: { ...intent, outcome: 'applied' },
    },
  };
};

const safeguardedControl = (
  decision: RoutingDecision,
): RoutingDecision['promptControl'] =>
  decision.promptControl && {
    ...decision.promptControl,
    outcome: 'safeguard',
  };

/** Probability coverage alone cannot promote above both the incumbent and the top choice. */
const supportedAdviceTier = (
  tier: RouterTier,
  reference: RouterTier,
  { choice, selectionBasis }: ClassifierResult['diagnostics'],
): RouterTier =>
  selectionBasis === 'probability' &&
  isRouterTier(choice) &&
  tierRank(tier) > tierRank(reference) &&
  tierRank(tier) > tierRank(choice)
    ? reference
    : tier;

const chooseAdvisorRoute = async (
  input: RequestRouteInput,
  matrix: RouteMatrix,
  refreshMatrix: () => RouteMatrix,
  selected: SelectedRoute,
  policy: string,
  toolContinuation: boolean,
  reviewResult?: ClassifierResult,
): Promise<SelectedRoute> => {
  const turn = input.identity.turn;
  const advisor = input.config.advisor;
  const budget =
    input.config.maxSessionBudget !== undefined &&
    input.accumulatedCost >= input.config.maxSessionBudget;
  if (
    (toolContinuation && !reviewResult) ||
    input.pinnedTier ||
    budget ||
    !turn ||
    (!reviewResult && input.cache.hasAdvisedDecision(turn)) ||
    !advisor?.enabled
  )
    return selected;
  const { candidates, activityCandidates } = reviewCandidates(matrix);
  const oneEffectivePlan =
    matrix.meaningfulActivities &&
    new Set(matrix.plans.map(planBehaviorKey)).size <= 1;
  if ((candidates.length <= 1 && !activityCandidates) || oneEffectivePlan) {
    selected.decision.advisor = 'bypassed';
    selected.decision.bypassReason = 'single-candidate';
    input.cache.rememberAdvisedDecision(
      turn,
      selected.decision,
      policy,
      input.config,
      selected.plan,
    );
    return selected;
  }
  if (!reviewResult) input.signal?.throwIfAborted();
  const routingDeadline =
    performance.now() + (advisor.timeoutMs ?? DEFAULT_CLASSIFIER_TIMEOUT_MS);
  const circuit = classifierScope(input);
  const request: ClassifierRequest = {
    ...evidenceFor(input),
    ...(activityCandidates
      ? {
          ...((input.goalScope?.current ?? input.goalScope?.previous)
            ? {
                activeGoal:
                  input.goalScope?.current ?? input.goalScope?.previous,
              }
            : {}),
          askContinuity: !input.goalScope?.current,
        }
      : {}),
    candidates,
    ...(activityCandidates
      ? { activityCandidates, askRoute: candidates.length > 1 }
      : {}),
    profile: input.profile.advisor,
    baselineTier: selectBaselinePlan(input.profileName, input.profile, matrix)
      .plan.tier,
    routingDeadline,
  };
  let shared = false;
  const classifyInitial = (): Promise<ClassifierResult> => {
    const flight = input.cache.startClassifier(
      createClassifierFlightKey(
        turn,
        input.profileName,
        candidates,
        advisorForProfile(advisor, input.profile.advisor) ?? advisor,
        JSON.stringify([
          policy,
          input.identity.owner,
          input.identity.branch,
          matrix.plans.map((plan) => plan.id),
          Boolean(activityCandidates),
          request.activeGoal
            ? createHash('sha256')
                .update(JSON.stringify(request.activeGoal))
                .digest('hex')
            : undefined,
          request.askContinuity,
        ]),
      ),
      input.config,
      request,
      (classifierRequest) =>
        runClassifierDetailed(advisor, classifierRequest, input.registry, {
          circuit,
        }),
    );
    shared = flight.shared;
    return waitForAbortable(flight.promise, input.signal).finally(
      flight.release,
    );
  };
  const result = reviewResult ?? (await classifyInitial());
  if (result.diagnostics.outcome === 'cancelled') {
    if (reviewResult) return selected;
    throw new DOMException('Advisor aborted', 'AbortError');
  }
  if (!reviewResult) input.signal?.throwIfAborted();
  const current = refreshMatrix();
  const candidate = candidates.find(
    (entry) => entry.id === result.advice?.candidateId,
  );
  const authorized =
    circuit.isCurrent() &&
    (reviewResult !== undefined || performance.now() < routingDeadline);
  const requestedActivity = authorized ? result.advice?.activity : undefined;
  const opsFloor =
    result.diagnostics.activity === 'ops' &&
    (requestedActivity === 'debug' || requestedActivity === 'code');
  const plan =
    authorized && candidate
      ? planForActivity(
          input.profile,
          current,
          supportedAdviceTier(
            candidate.tier,
            selected.plan.tier,
            result.diagnostics,
          ),
          requestedActivity,
          opsFloor,
        )
      : undefined;
  const activity = opsFloor && plan?.cell === 'ops' ? 'ops' : requestedActivity;
  // Advice resolves a current cell; representative IDs never become physical targets by themselves.
  const validated =
    plan &&
    matrix.plans.some((entry) => entry.id === plan.id) &&
    // Reranking cannot introduce a cell outside the classifier's eligibility fence.
    ((input.getCurrentEngine?.() ?? input.profile.engine) !== 'auto' ||
      (matrix.plans.length === current.plans.length &&
        matrix.plans.every((entry, i) => current.plans[i]?.id === entry.id)));
  if (!validated && reviewResult) {
    selected.decision = {
      ...selected.decision,
      reasonCode: 'continuation',
      advisor: 'classifier-fallback',
      adviceSource: 'review',
      bypassReason: undefined,
      reuse: 'continuation',
      classification: result.diagnostics,
      errorClass:
        result.diagnostics.outcome === 'deadline'
          ? 'deadline'
          : 'advisor-unavailable',
    };
    return selected;
  }
  if (
    validated &&
    !reviewResult &&
    input.goalScope &&
    result.diagnostics.activityOutcome === 'selected' &&
    !input.signal?.aborted
  ) {
    const goal =
      result.goalRelation === 'continuation'
        ? input.goalScope.previous
        : (input.goalScope.current ??
          (result.goalRelation === 'new-task'
            ? currentGoalExcerpt(
                request.context,
                Math.min(256, Math.floor((advisor.maxStateTokens ?? 0) / 4)),
                request.notificationIndices,
                advisor.context,
              )
            : undefined));
    input.cache.finishGoal(input.goalScope, goal?.text ? goal : undefined);
  }
  if (validated)
    selected = {
      plan,
      continuedGoal:
        result.goalRelation === 'continuation' &&
        !!input.goalScope?.previous &&
        result.diagnostics.activityOutcome === 'selected',
      decision: {
        ...decisionForPlan(input, plan, 'classifier'),
        activity,
        activityPreference: opsFloor ? requestedActivity : undefined,
        isClassifier: true,
        advisor: 'classifier',
      },
    };
  else {
    const baseline = selectBaselinePlan(
      input.profileName,
      input.profile,
      current,
    );
    selected = {
      plan: baseline.plan,
      decision: {
        ...decisionForPlan(input, baseline.plan, baseline.reasonCode),
        advisor: 'classifier-fallback',
        errorClass: 'advisor-unavailable',
      },
    };
  }
  selected.decision.adviceSource = reviewResult ? 'review' : 'initial';
  selected.decision.classification =
    !validated && result.diagnostics.outcome === 'selected'
      ? {
          ...result.diagnostics,
          outcome:
            !reviewResult && performance.now() >= routingDeadline
              ? 'deadline'
              : 'unavailable',
        }
      : result.diagnostics;
  selected.decision.reuse = shared ? 'shared' : undefined;
  selected.decision.routingLatencyMs = result.diagnostics.latencyMs;
  if (selected.decision.classification.outcome === 'deadline')
    selected.decision.errorClass = 'deadline';
  if (!toolContinuation)
    input.cache.rememberAdvisedDecision(
      turn,
      selected.decision,
      policy,
      input.config,
      selected.plan,
    );
  return selected;
};

const applySwitchPolicy = (
  input: RequestRouteInput,
  incumbent: SelectedRoute | undefined,
  proposed: SelectedRoute,
  contextTokens: number,
  economics: RequestEconomics,
): SelectedRoute => {
  if (
    !incumbent ||
    proposed.decision.advisor !== 'classifier' ||
    !proposed.decision.classification
  )
    return proposed;
  const proposedPair = proposed.plan.attempts[0];
  const actualPair =
    incumbent.plan.attempts.find(
      (pair) => pair.model === incumbent.decision.targetLabel,
    ) ?? incumbent.plan.attempts[0];
  if (
    actualPair.model === proposedPair.model &&
    actualPair.thinking === proposedPair.thinking
  )
    return proposed;
  const currentModelRef = parseCanonicalModelRef(actualPair.model);
  const proposedModelRef = parseCanonicalModelRef(proposedPair.model);
  const currentModel = input.registry.find(
    currentModelRef.provider,
    currentModelRef.modelId,
  );
  const nextModel = input.registry.find(
    proposedModelRef.provider,
    proposedModelRef.modelId,
  );
  if (!currentModel || !nextModel) return proposed;
  const priorAssistant = routingContext(input).messages.findLast(
    (message) => message.role === 'assistant',
  );
  const usage =
    priorAssistant?.role === 'assistant' &&
    priorAssistant.provider === currentModelRef.provider &&
    priorAssistant.model === currentModelRef.modelId
      ? priorAssistant.usage
      : undefined;
  const recordedGeneration =
    input.lastDecision?.targetLabel === actualPair.model
      ? input.lastDecision.generation
      : undefined;
  const observed: GenerationDiagnostics | undefined =
    recordedGeneration ??
    (usage
      ? {
          transition: 'same-model',
          contextTruncated: false,
          attempts: 1,
          inputTokens: usage.input,
          outputTokens: usage.output,
          cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
        }
      : undefined);
  const previousGeneration =
    observed && priorAssistant && responseModelDiffers(priorAssistant)
      ? { ...observed, modelMismatch: true }
      : observed;
  const adviceConfidence = selectedAdviceConfidence(
    proposed.decision.classification,
    {
      tier: actualPair.tier !== proposedPair.tier,
      activity: incumbent.decision.activity !== proposed.decision.activity,
    },
  );
  const policy = effectivePolicy(input.config, input.mode.mode, input.profile);
  const current = economics.quote(
    actualPair,
    input.mode.mode,
    proposed.decision.activity,
  );
  const next = economics.quote(
    proposedPair,
    input.mode.mode,
    proposed.decision.activity,
  );
  const useEconomics =
    !previousGeneration?.modelMismatch &&
    current &&
    next &&
    (current.proposed.cache ||
      next.proposed.cache ||
      input.cacheRetention === 'none' ||
      usesOneHourWrites(current.proposed) ||
      usesOneHourWrites(next.proposed) ||
      policy.returnRule !== undefined);
  const decision = evaluateSwitch({
    ...(useEconomics
      ? {
          economics: {
            current: { ...current.proposed, outputScale: 1 },
            proposed: next.proposed,
          },
        }
      : {}),
    current: actualPair,
    proposed: proposedPair,
    currentModel,
    proposedModel: nextModel,
    config: {
      ...input.config,
      switchPolicy: policy,
    },
    ...(previousGeneration ? { previousGeneration } : {}),
    contextTokens,
    outputTokens: previousGeneration?.outputTokens ?? 0,
    adviceConfidence,
  });
  const decorated = {
    ...proposed.decision,
    switchCost: decision.diagnostic,
  };
  if (decision.accepted) return { ...proposed, decision: decorated };
  return {
    plan: incumbent.plan,
    decision: {
      ...incumbent.decision,
      reasonCode: 'classifier',
      advisor: 'classifier',
      isClassifier: true,
      adviceSource: 'review',
      classification: proposed.decision.classification,
      proposedRoute: {
        activity: proposed.decision.activity,
        tier: proposedPair.tier,
        model: proposedPair.model,
        thinking: proposedPair.thinking,
      },
      switchCost: decision.diagnostic,
    },
  };
};

const continueCompatibleRoute = (
  input: RequestRouteInput,
  selected: SelectedRoute,
  matrix: RouteMatrix,
  eligible: () => RouteMatrix,
  assistant: AssistantMessage | undefined,
  mustContinueGoogle: boolean,
): SelectedRoute => {
  if (
    !assistant ||
    (!mustContinueGoogle && selected.decision.reasonCode !== 'baseline') ||
    (mustContinueGoogle &&
      selected.decision.targetProvider === assistant.provider &&
      selected.decision.targetModelId === assistant.model)
  )
    return selected;
  const priorRef = `${assistant.provider}/${assistant.model}`;
  const record = input.identity.turn
    ? input.cache.continuationFor(input.identity.turn)
    : undefined;
  const previous =
    record?.decision ??
    (input.lastDecision?.targetLabel === priorRef
      ? input.lastDecision
      : undefined);
  // A stale keyed route is not local compatibility evidence. Google signatures still bind the model.
  if (!mustContinueGoogle && previous?.promptControl?.outcome === 'applied')
    return selected;
  const plans = (mustContinueGoogle ? eligible() : matrix).plans;
  const compatible = plans
    .flatMap((plan) => plan.attempts.map((pair) => ({ plan, pair })))
    .filter(
      ({ pair }) =>
        pair.model === priorRef &&
        (mustContinueGoogle || pair.tier === previous?.tier),
    );
  // A mode change can alter effort or model. Do not invent another activity to reuse a model.
  const match =
    compatible.find(
      ({ plan, pair }) =>
        plan.cell === previous?.routeCell &&
        pair.thinking === previous?.thinking,
    ) ??
    compatible.find(({ plan }) => plan.cell === previous?.routeCell) ??
    (mustContinueGoogle ? compatible[0] : undefined);
  if (!match && mustContinueGoogle)
    throw new Error('No compatible route for Google tool continuation.');
  if (!match) return selected;
  return {
    plan: match.plan,
    decision: {
      ...decisionForPair(input.profileName, match.pair, 'continuation'),
      routeCell: match.plan.cell,
      ...modeFields(input, match.plan),
      activity:
        match.plan.cell === previous?.routeCell
          ? previous?.activity
          : undefined,
      advisor: selected.decision.advisor,
      bypassReason: selected.decision.bypassReason,
    },
  };
};

const tierRank = (tier: RouterTier): number =>
  ROUTER_TIERS.length - ROUTER_TIERS.indexOf(tier);

/** A repeated failure raises the route to the floor tier; budget never admits high. */
const applyEscalation = (
  input: RequestRouteInput,
  selected: SelectedRoute,
  matrix: RouteMatrix,
  budget: boolean,
  policy: string,
  { state, floor }: ReturnType<typeof updateEscalation>,
): SelectedRoute => {
  input.cache.setEscalation(state);
  if (
    state.costRecovery &&
    (!recoveryScopeMatches(state, input, policy) || budget)
  )
    return selected;
  if (!floor || tierRank(selected.plan.tier) >= tierRank(floor))
    return selected;
  const plan = [...ROUTER_TIERS]
    .reverse()
    .filter(
      (tier) =>
        tierRank(tier) >= tierRank(floor) && !(budget && tier === 'high'),
    )
    .map((tier) =>
      planForActivity(
        input.profile,
        matrix,
        tier,
        selected.decision.activityPreference ?? selected.plan.cell,
        selected.decision.activityPreference !== undefined,
      ),
    )
    .find((entry) => entry !== undefined);
  if (!plan) return selected;
  const {
    activityPreference,
    advisor,
    adviceSource,
    bypassReason,
    classification,
  } = selected.decision;
  const activity = activityForPlan(selected.decision, plan);
  return {
    plan,
    decision: {
      ...decisionForPlan(input, plan, 'escalation'),
      activity,
      activityPreference,
      advisor,
      adviceSource,
      bypassReason,
      classification,
      promptControl: safeguardedControl(selected.decision),
      escalatedFrom: selected.plan.tier,
    },
  };
};

const startRouting = (
  input: RequestRouteInput,
  contextTokens: number,
  budget: boolean,
) => {
  const engineFor = () =>
    input.getCurrentEngine?.() ?? input.profile.engine ?? 'table';
  const engine = engineFor();
  const policyKey = () =>
    opaqueId([
      engineFor(),
      input.engineRevision,
      input.identity.owner,
      input.config.maxSessionBudget,
      input.config.models,
      input.getCurrentMode().mode,
      input.profileName,
      input.profile,
      input.pinnedTier,
      input.thinkingOverrides,
      input.config.advisor,
      input.config.activityRouting,
      effectivePolicy(input.config, input.getCurrentMode().mode, input.profile),
      budget,
    ]);
  const basePolicy = policyKey();
  const ticket = input.cache.learning.begin({
    config: input.config,
    policy: basePolicy,
    identity: input.identity,
    context: input.context,
    nowMs: input.holds?.now() ?? Date.now(),
  });
  const economics = createRequestEconomics({
    config: input.config,
    profile: input.profile,
    context: input.context,
    contextTokens,
    engine,
    retention: input.cacheRetention,
    holds: input.holds,
    ticket,
    find: (provider, id) => input.registry.find(provider, id),
  });
  return { engineFor, engine, policyKey, basePolicy, ticket, economics };
};

const dispatchPolicy = (
  input: RequestRouteInput,
  routing: ReturnType<typeof startRouting>,
  bound: ReturnType<typeof bindEngine>,
  mode: ResolvedMode['mode'],
  recovery: boolean,
  requestCount: number,
) => {
  const { engineFor, engine, policyKey, basePolicy, economics, ticket } =
    routing;
  const isCurrent = (scope: RequestScope) => {
    try {
      return (
        !(
          scope === 'policy'
            ? input.signal
            : (input.generationSignal ?? input.signal)
        )?.aborted &&
        input.isNativeRequestCurrent?.(scope) !== false &&
        input.getCurrentConfig() === input.config &&
        input.config.profiles[input.profileName] === input.profile &&
        (scope === 'completion' ||
          (engineFor() === engine && input.getCurrentMode().mode === mode))
      );
    } catch {
      // A torn-down host cannot authorize a retry or invalidate an emitted answer.
      return false;
    }
  };
  const current = () => isCurrent('policy');
  return {
    ...bound,
    current,
    canDispatchAttempt: () => isCurrent('attempt'),
    canRecordCompletion: () => isCurrent('completion'),
    admitAttempt: (pair: RoutePair, model: Model<Api>) =>
      economics.admit(pair, mode, recovery, model, bound.decision.activity),
    complete: (model: Model<Api>, message: AssistantMessage) => {
      if (!ticket.active || !current() || basePolicy !== policyKey()) {
        ticket.complete();
        return;
      }
      bound.complete(model, message);
      try {
        input.recordReplay?.(bound.decision);
      } catch {
        // A recorder failure cannot turn a completed reply into a retry.
      }
    },
    discard: () => {
      if (input.identity.turn)
        input.cache.cancelReview(input.identity.turn, requestCount);
      ticket.complete();
    },
  };
};

const progressAllowed = (input: RequestRouteInput) => {
  const notifications = new Set(input.notificationIndices);
  const lastUser = input.context.messages.findLastIndex(
    (message, index) => message.role === 'user' && !notifications.has(index),
  );
  return !input.notificationIndices?.some((index) => index > lastUser);
};

const engineBypass = (
  input: RequestRouteInput,
  advised: SelectedRoute,
  selected: SelectedRoute,
  mandatory: boolean,
  budget: boolean,
  recovery: boolean,
  validContinuation: boolean,
) => {
  if (mandatory) return 'native';
  if (input.pinnedTier) return 'pin';
  if (budget) return 'budget';
  if (recovery) return 'recovery';
  if (selected.decision.promptControl) return 'control';
  if (!validContinuation) return 'invalid-continuation';
  const { decision } = advised;
  if (
    decision.isClassifier &&
    decision.classification?.outcome === 'selected' &&
    decision.reuse !== 'same-turn'
  )
    return;
  return decision.reuse ? 'reuse' : 'no-advice';
};

export const prepareRouterRequest = async (
  input: RequestRouteInput,
): Promise<PreparedRouterRequest> => {
  input.signal?.throwIfAborted();
  input = {
    ...input,
    goalScope: input.cache.beginGoal(
      input.identity.turn,
      input.identity.previousTurn,
      input.identity.owner,
      input.identity.branch,
      input.profileName,
      input.config,
    ),
  };
  const imageAttached = hasImageAttachment(input.context);
  const contextTokens = estimateRequestTokens(input.context);
  const budget =
    input.config.maxSessionBudget !== undefined &&
    input.accumulatedCost >= input.config.maxSessionBudget;
  const tail = routingContext(input).messages.at(-1);
  const toolContinuation = tail?.role === 'toolResult';
  const latest = routingContext(input).messages.findLast(
    (entry) => entry.role === 'assistant',
  );
  const priorAssistant = latest?.role === 'assistant' ? latest : undefined;
  const mustContinueGoogle = priorAssistant
    ? requiresGoogleContinuation(priorAssistant)
    : false;
  const routing = startRouting(input, contextTokens, budget);
  const { engine, engineFor, ticket, economics, basePolicy } = routing;
  const held = updateEscalation(input.cache.escalation(), {
    messages: routingContext(input).messages,
    incumbent: undefined,
    holdTurns: 0,
  });
  const mandatory = toolContinuation && mustContinueGoogle;
  const allowRecovery = !budget && !input.pinnedTier && !mandatory;
  const heldFloor = allowRecovery && !!held.floor && !held.costRecovery;
  let recovering =
    allowRecovery &&
    held.costRecovery === true &&
    recoveryScopeMatches(held.state, input, basePolicy);
  let quotaHeld = false;
  const matrixFor = (
    tokens: number,
    mode = input.mode.mode,
    recovery = recovering || heldFloor,
  ) => {
    let blocked = false;
    const matrix = buildRouteMatrix(
      input.profile,
      economics.find,
      imageAttached,
      tokens,
      input.thinkingOverrides,
      input.config.activityRouting !== 'off',
      input.pinnedTier,
      {
        mode,
        budgetExceeded: budget,
        recoverCostHigh: recovering,
        admit: (pair) => {
          const hold = input.holds?.lookup(input.config, pair.model);
          if (hold) blocked = true;
          if (hold?.kind === 'quota') quotaHeld = true;
          return economics.admit(pair, mode, recovery);
        },
      },
    );
    if (blocked && !matrix.plans.length)
      throw new Error('No eligible route. On hold: configured models.');
    return matrix;
  };
  let matrix = matrixFor(contextTokens);
  const turn = input.identity.turn;
  let policy = JSON.stringify([basePolicy, recovering]);
  let continuationRoute = toolContinuation
    ? canReuseContinuation(input, matrix, policy, priorAssistant, imageAttached)
    : undefined;
  if (
    continuationRoute &&
    !input.pinnedTier &&
    !budget &&
    !mustContinueGoogle &&
    continuationRoute.plan.tier === 'high' &&
    continuationRoute.plan.mode?.mode === 'cost' &&
    continuationRoute.plan.mode.lever !== 'none'
  ) {
    const recovery = updateEscalation(input.cache.escalation(), {
      messages: routingContext(input).messages,
      incumbent: 'high',
      recoverCostHigh: true,
      holdTurns: effectivePolicy(input.config, 'cost', input.profile)
        .escalationHoldTurns,
    });
    if (recovery.costRecovery && recovery.state !== input.cache.escalation()) {
      recovering = true;
      const recoveredMatrix = matrixFor(
        contextTokens,
        input.getCurrentMode().mode,
      );
      const prior = continuationRoute;
      const plan = planForActivity(
        input.profile,
        recoveredMatrix,
        'high',
        prior.decision.activityPreference ?? prior.plan.cell,
        prior.decision.activityPreference !== undefined,
      );
      if (plan?.mode?.recovery) {
        input.cache.setEscalation({
          ...recovery.state,
          recoveryScope: {
            config: input.config,
            policy: basePolicy,
            branch: [...input.identity.branch],
          },
        });
        matrix = recoveredMatrix;
        policy = JSON.stringify([basePolicy, recovering]);
        continuationRoute = {
          plan,
          decision: {
            ...decisionForPlan(input, plan, 'cost-recovery'),
            activity: activityForPlan(prior.decision, plan),
            activityPreference: prior.decision.activityPreference,
            advisor: 'bypassed',
            bypassReason: 'tool-continuation',
            promptControl: safeguardedControl(prior.decision),
          },
        };
      } else {
        // An ineligible recovery proposal must not reset a valid running task to baseline.
        recovering = false;
      }
    }
  }

  let selected: SelectedRoute | undefined = toolContinuation
    ? continuationRoute
    : turn
      ? input.cache.reusableAdvisedDecision(
          turn,
          policy,
          input.config,
          matrix.plans,
        )
      : undefined;
  const validContinuation =
    !toolContinuation || continuationRoute !== undefined;
  const incumbent = continuationRoute;
  // Keep the full matrix for the next review if this request changes cells.
  let currentMatrix = withRetainedPlan(matrix, incumbent?.plan);
  const refreshMatrix = (
    mode = input.getCurrentMode().mode,
    recovery?: boolean,
  ) => {
    matrix = matrixFor(contextTokens, mode, recovery);
    currentMatrix = withRetainedPlan(matrix, incumbent?.plan);
    return currentMatrix;
  };
  selected ??= baselineRoute(input, matrix, toolContinuation);
  input.cache.clearReviewsExcept(turn);
  const requestCount = turn ? input.cache.requestCount(turn) : 0;
  const stamp = reviewStamp(
    input,
    currentMatrix,
    selected,
    policy,
    requestCount,
  );
  const reviewResult =
    turn &&
    toolContinuation &&
    validContinuation &&
    !mustContinueGoogle &&
    !selected.decision.promptControl
      ? input.cache.takeReview(turn, stamp)
      : undefined;
  selected = await chooseAdvisorRoute(
    input,
    currentMatrix,
    refreshMatrix,
    selected,
    policy,
    toolContinuation,
    reviewResult,
  );
  input.signal?.throwIfAborted();
  if (engineFor() !== engine)
    throw new DOMException('Router engine changed', 'AbortError');
  const advised = selected;
  const controlled = applyUserControl(
    input,
    selected,
    currentMatrix,
    budget,
    imageAttached,
    recovering || heldFloor,
  );
  selected = controlled;
  if (reviewResult?.advice && selected.decision.isClassifier)
    selected = applySwitchPolicy(
      input,
      incumbent,
      selected,
      contextTokens,
      economics,
    );
  if (toolContinuation)
    selected = continueCompatibleRoute(
      input,
      selected,
      matrix,
      () => matrixFor(0),
      priorAssistant,
      mustContinueGoogle,
    );
  const mode = input.getCurrentMode().mode;
  let recovery = recovering;
  if (!input.pinnedTier && !mandatory) {
    const hold = updateEscalation(input.cache.escalation(), {
      messages: routingContext(input).messages,
      // The incumbent issued the failing tool call, even if review proposed a downshift.
      incumbent: incumbent?.plan.tier ?? selected.plan.tier,
      holdTurns: effectivePolicy(input.config, mode, input.profile)
        .escalationHoldTurns,
    });
    recovery ||= !!hold.floor && !hold.costRecovery && !budget;
    if (recovery && !recovering && !heldFloor && engine === 'auto')
      refreshMatrix(mode, true);
    selected = applyEscalation(
      input,
      selected,
      currentMatrix,
      budget,
      basePolicy,
      hold,
    );
  }
  const continuing =
    ticket.incumbent &&
    (toolContinuation
      ? validContinuation && ticket.incumbent.turn === turn
      : advised.continuedGoal &&
        ticket.incumbent.turn === input.identity.previousTurn);
  const bound = bindEngine({
    engine,
    mode,
    table: selected,
    advised,
    matrix: currentMatrix,
    profile: input.profile,
    config: input.config,
    economics,
    ticket,
    continuing: !!continuing,
    unmarkedIntercom:
      !!input.unmarkedIntercom &&
      !toolContinuation &&
      ticket.incumbent?.turn === input.identity.previousTurn,
    decisionFor: (plan, pair) =>
      decisionForPlan(input, plan, advised.decision.reasonCode, pair),
    progressAllowed: progressAllowed(input),
    bypass: engineBypass(
      input,
      advised,
      selected,
      mandatory,
      budget,
      recovery,
      validContinuation,
    ),
  });
  selected = bound;
  if (toolContinuation && !mustContinueGoogle)
    scheduleBackgroundReview(
      input,
      withRetainedPlan(matrix, selected.plan),
      selected,
      policy,
      requestCount,
      validContinuation,
    );
  selected.decision.generation = undefined;
  return {
    ...dispatchPolicy(input, routing, bound, mode, recovery, requestCount),
    onControlFailure: controlled.onControlFailure,
    quotaHeld,
    notificationIndices: input.notificationIndices,
    profile: input.profile,
    ...(turn ? { turn } : {}),
    branch: input.identity.branch,
    policy,
    config: input.config,
    toolContinuation,
    ...(priorAssistant ? { priorAssistant } : {}),
    mustContinueGoogle,
    imageAttached,
    ...(input.thinkingOverrides
      ? { thinkingOverrides: input.thinkingOverrides }
      : {}),
  };
};
