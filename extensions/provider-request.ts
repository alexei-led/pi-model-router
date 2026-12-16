import { createHash } from 'node:crypto';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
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
  responseModelDiffers,
} from './context';
import { isRouterTier, parseCanonicalModelRef } from './domain';
import { type EscalationState, updateEscalation } from './escalation';
import { effectivePolicy } from './modes';
import type { ClassifierCircuitScope } from './privacy/classifier-circuit';
import { promptKeyword, promptTierPlan } from './prompt-controls';
import {
  createClassifierFlightKey,
  type GoalScope,
  type ProviderTurnCache,
  type ReviewStamp,
  waitForAbortable,
} from './provider-turns';
import {
  buildRouteMatrix,
  currentPlanPairs,
  decisionForPair,
  planBehaviorKey,
  type RouteMatrix,
  selectBaselinePlan,
  stepPlanEffort,
} from './routing';
import { evaluateSwitch } from './switch-policy';
import type {
  ClassifierRequest,
  ClassifierResult,
  GenerationDiagnostics,
  PromptKeyword,
  ResolvedMode,
  RoutePlan,
  RouterConfig,
  RouterProfile,
  RouterThinkingByTier,
  RouterTier,
  RoutingDecision,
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

export interface PreparedRouterRequest {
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
  profileName: string;
  profile: RouterProfile;
  config: RouterConfig;
  getCurrentConfig: () => RouterConfig;
  isNativeRequestCurrent?: () => boolean;
  context: Context;
  notificationIndices?: readonly number[] | undefined;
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
  cache: ProviderTurnCache;
  goalScope?: GoalScope | undefined;
  onReview?: ((decision: RoutingDecision) => void) | undefined;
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

interface SelectedRoute {
  decision: RoutingDecision;
  plan: RoutePlan;
}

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
): RoutingDecision => ({
  ...decisionForPair(input.profileName, plan.attempts[0], reason),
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

const canReuseContinuation = (
  input: RequestRouteInput,
  matrix: RouteMatrix,
  policy: string,
  assistant: AssistantMessage | undefined,
  imageAttached: boolean,
): SelectedRoute | undefined => {
  const turn = input.identity.turn;
  const record = turn ? input.cache.continuationFor(turn) : undefined;
  if (
    !record ||
    !assistant ||
    record.policy !== policy ||
    record.config !== input.config ||
    record.decision.profile !== input.profileName ||
    !branchExtends(record.branch, input.identity.branch) ||
    assistant.provider !== record.decision.targetProvider ||
    assistant.model !== record.decision.targetModelId ||
    !matrix.plans.some(
      (plan) => plan.id === (record.plan.sourcePlanId ?? record.plan.id),
    ) ||
    !(
      record.plan.sourcePlanId
        ? currentPlanPairs(
            record.plan,
            (provider, id) => input.registry.find(provider, id),
            imageAttached,
          )
        : record.plan.attempts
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
    plan: record.plan,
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
      profile.advisor,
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
    context: input.context,
    notificationIndices: input.notificationIndices,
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

/** Resolve accepted intent without weakening an undeclared ops floor to generic. */
const planForActivity = (
  profile: RouterProfile,
  matrix: RouteMatrix,
  tier: RouterTier,
  activity: RoutePlan['cell'],
  protectOps = false,
): RoutePlan | undefined => {
  const specific = matrix.plans.find(
    (entry) => entry.tier === tier && entry.cell === activity,
  );
  if (specific) return specific;
  const retainedOps =
    protectOps &&
    activity &&
    !profile.activityResets?.[activity]?.includes(tier) &&
    !profile.activities?.[activity]?.[tier]
      ? matrix.plans.find(
          (entry) => entry.tier === tier && entry.cell === 'ops',
        )
      : undefined;
  return (
    retainedOps ??
    matrix.plans.find((entry) => entry.tier === tier && !entry.cell)
  );
};

const applyPromptControl = (
  input: RequestRouteInput,
  selected: SelectedRoute,
  matrix: RouteMatrix,
  keyword: PromptKeyword,
  budget: boolean,
  imageAttached: boolean,
): SelectedRoute => {
  const retain = (
    outcome: NonNullable<RoutingDecision['promptControl']>['outcome'],
  ) => ({
    ...selected,
    decision: { ...selected.decision, promptControl: { keyword, outcome } },
  });
  if (input.pinnedTier) return retain('pinned');
  if (budget) return retain('budget');
  if (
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
    decision: {
      ...selected.decision,
      mode: undefined,
      modeSource: undefined,
      modeLever: undefined,
      modeSourceTier: undefined,
      costRecovery: undefined,
      ...decisionForPlan(input, plan, selected.decision.reasonCode),
      activity: preference
        ? plan.cell === 'ops'
          ? 'ops'
          : preference
        : selected.decision.activity,
      promptControl: { keyword, outcome: 'applied' },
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
    context: input.context,
    notificationIndices: input.notificationIndices,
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
  const validated = plan && matrix.plans.some((entry) => entry.id === plan.id);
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
                input.context,
                Math.min(256, Math.floor((advisor.maxStateTokens ?? 0) / 4)),
                input.notificationIndices,
              )
            : undefined));
    input.cache.finishGoal(input.goalScope, goal?.text ? goal : undefined);
  }
  if (validated)
    selected = {
      plan,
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
  const decision = evaluateSwitch({
    current: actualPair,
    proposed: proposedPair,
    currentModel,
    proposedModel: nextModel,
    config: {
      ...input.config,
      switchPolicy: effectivePolicy(
        input.config,
        input.mode.mode,
        input.profile,
      ),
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
  incumbentTier: RouterTier | undefined,
): SelectedRoute => {
  const { state, floor } = updateEscalation(input.cache.escalation(), {
    messages: routingContext(input).messages,
    // Review may downshift, but the incumbent issued the failing tool call.
    incumbent: incumbentTier ?? selected.plan.tier,
    holdTurns: effectivePolicy(input.config, input.mode.mode, input.profile)
      .escalationHoldTurns,
  });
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
  const activity = activityPreference
    ? plan.cell === 'ops'
      ? 'ops'
      : activityPreference
    : selected.decision.activity;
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
  // Never search history for a control. A tool result or idle notification does not open a turn.
  const keyword =
    input.identity.turn && tail?.role === 'user'
      ? promptKeyword(extractTextFromContent(tail.content))
      : undefined;
  const latest = routingContext(input).messages.findLast(
    (entry) => entry.role === 'assistant',
  );
  const priorAssistant = latest?.role === 'assistant' ? latest : undefined;
  const mustContinueGoogle = priorAssistant
    ? requiresGoogleContinuation(priorAssistant)
    : false;
  const basePolicy = JSON.stringify([
    input.mode.mode,
    input.profileName,
    input.profile,
    input.pinnedTier,
    input.thinkingOverrides,
    input.config.advisor,
    input.config.activityRouting,
    effectivePolicy(input.config, input.mode.mode, input.profile),
    budget,
  ]);
  const held = updateEscalation(input.cache.escalation(), {
    messages: routingContext(input).messages,
    incumbent: undefined,
    holdTurns: 0,
  });
  let recovering =
    held.costRecovery === true &&
    recoveryScopeMatches(held.state, input, basePolicy) &&
    !budget &&
    !input.pinnedTier &&
    !(toolContinuation && mustContinueGoogle);
  const matrixFor = (tokens: number, mode = input.mode.mode) =>
    buildRouteMatrix(
      input.profile,
      (provider, id) => input.registry.find(provider, id),
      imageAttached,
      tokens,
      input.thinkingOverrides,
      input.config.activityRouting !== 'off',
      input.pinnedTier,
      { mode, budgetExceeded: budget, recoverCostHigh: recovering },
    );
  let matrix = matrixFor(contextTokens);
  let currentMatrix = matrix;
  const available = () => {
    currentMatrix = matrixFor(contextTokens, input.getCurrentMode().mode);
    return currentMatrix;
  };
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
        currentMatrix = matrix;
        policy = JSON.stringify([basePolicy, recovering]);
        continuationRoute = {
          plan,
          decision: {
            ...decisionForPlan(input, plan, 'cost-recovery'),
            activity: prior.decision.activityPreference
              ? plan.cell === 'ops'
                ? 'ops'
                : prior.decision.activityPreference
              : prior.decision.activity,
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

  let selected = toolContinuation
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
  selected ??= baselineRoute(input, matrix, toolContinuation);
  input.cache.clearReviewsExcept(turn);
  const requestCount = turn ? input.cache.requestCount(turn) : 0;
  const stamp = reviewStamp(input, matrix, selected, policy, requestCount);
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
    matrix,
    available,
    selected,
    policy,
    toolContinuation,
    reviewResult,
  );
  input.signal?.throwIfAborted();
  if (keyword)
    selected = applyPromptControl(
      input,
      selected,
      currentMatrix,
      keyword,
      budget,
      imageAttached,
    );
  if (reviewResult?.advice && selected.decision.isClassifier)
    selected = applySwitchPolicy(input, incumbent, selected, contextTokens);
  if (toolContinuation)
    selected = continueCompatibleRoute(
      input,
      selected,
      matrix,
      () => matrixFor(0),
      priorAssistant,
      mustContinueGoogle,
    );
  if (!input.pinnedTier && !(toolContinuation && mustContinueGoogle))
    selected = applyEscalation(
      input,
      selected,
      currentMatrix,
      budget,
      basePolicy,
      incumbent?.plan.tier,
    );
  if (toolContinuation && !mustContinueGoogle)
    scheduleBackgroundReview(
      input,
      matrix,
      selected,
      policy,
      requestCount,
      validContinuation,
    );
  selected.decision.generation = undefined;
  return {
    ...selected,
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
