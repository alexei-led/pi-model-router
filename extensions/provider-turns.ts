import type {
  SessionBeforeCompactEvent,
  SessionCompactEvent,
} from '@earendil-works/pi-coding-agent';
import { MAX_TURN_CACHE_ENTRIES } from './constants';
import type { OmittedAttempt } from './context';
import { isRouterActivity } from './domain';
import type { EscalationState } from './escalation';
import { createClassifierCircuit } from './privacy/classifier-circuit';
import { createProviderLearning, opaqueId } from './provider-learning';
import type {
  AdvisorConfig,
  ClassifierRequest,
  ClassifierResult,
  ClassifierTextExcerpt,
  PromptControl,
  RouteCandidate,
  RoutePlan,
  RouterConfig,
  RouterProfile,
  RoutingDecision,
} from './types';

interface ControlScope {
  owner: string;
  entryId: string;
  tailId: string;
  config: RouterConfig;
  profile: RouterProfile;
  branch: readonly string[];
  omitted: OmittedAttempt | undefined;
}

interface ControlRetry {
  epoch: number;
  tailId: string;
  config: RouterConfig;
  profile: RouterProfile;
  length: number;
  ancestry: string;
  count: number;
  errorDigest: string;
  intent: Omit<PromptControl, 'outcome'>;
  compaction?: { attemptId: string; editId: string; id: string };
}

interface PendingOverflow {
  owner: string;
  key: string;
  retry: ControlRetry;
  started?: { attemptId: string; editId: string; signal: AbortSignal };
}

export interface ControlClaim {
  retry: ControlRetry['intent'] | undefined;
  onControlFailure: (
    control: PromptControl,
    error: string,
    overflow: boolean,
  ) => void;
}

interface ContinuationRecord {
  plan: RoutePlan;
  turn: string;
  policy: string;
  branch: string[];
  decision: RoutingDecision;
  toolCalls: Set<string>;
  config: RouterConfig;
}

interface AdvisedTurnRecord {
  plan: RoutePlan;
  policy: string;
  config: RouterConfig;
  decision: RoutingDecision;
}

export interface ReviewStamp {
  contextLength: number;
  contextDigest: string;
  prefixDigest: (length: number) => string;
  identity: string;
  branch: readonly string[];
  requestCount: number;
  signal?: AbortSignal | undefined;
}

interface BackgroundReview {
  contextLength: number;
  contextDigest: string;
  identity: string;
  branch: readonly string[];
  startedAtRequest: number;
  controller: AbortController;
  signal: AbortSignal;
  result?: ClassifierResult;
}

interface ClassifierFlight {
  config: RouterConfig;
  promise: Promise<ClassifierResult>;
  controller: AbortController;
  waiters: number;
}

export interface ClassifierFlightLease {
  promise: Promise<ClassifierResult>;
  shared: boolean;
  release: () => void;
}

export interface GoalScope {
  readonly epoch: number;
  readonly turn: string | undefined;
  readonly owner: string | undefined;
  readonly branch: readonly string[];
  readonly profile: string;
  readonly config: RouterConfig;
  readonly current?: ClassifierTextExcerpt | undefined;
  readonly previous?: ClassifierTextExcerpt | undefined;
}

export interface ProviderTurnCache {
  readonly learning: ReturnType<typeof createProviderLearning>;
  /** Only a newer generation, not a waiting caller or learning reset, retires the writer. */
  beginStream: () => {
    beginGeneration: () => void;
    isLatest: () => boolean;
  };
  beginGoal: (
    turn: string | undefined,
    previousTurn: string | undefined,
    owner: string | undefined,
    branch: readonly string[],
    profile: string,
    config: RouterConfig,
  ) => GoalScope;
  finishGoal: (
    scope: GoalScope,
    goal: ClassifierTextExcerpt | undefined,
  ) => void;
  continuationFor: (turn: string) => ContinuationRecord | undefined;
  deleteContinuation: (turn: string) => void;
  rememberContinuation: (record: ContinuationRecord) => void;
  hasAdvisedDecision: (turn: string) => boolean;
  deleteAdvisedDecision: (turn: string, config: RouterConfig) => void;
  rememberAdvisedDecision: (
    turn: string,
    decision: RoutingDecision,
    policy: string,
    config: RouterConfig,
    plan: RoutePlan,
  ) => void;
  reusableAdvisedDecision: (
    turn: string,
    policy: string,
    config: RouterConfig,
    plans: readonly RoutePlan[],
  ) => { decision: RoutingDecision; plan: RoutePlan } | undefined;
  claimControlUser: (scope: ControlScope) => ControlClaim | false;
  onCompaction: (
    event:
      | Pick<
          SessionBeforeCompactEvent,
          'type' | 'reason' | 'willRetry' | 'branchEntries' | 'signal'
        >
      | SessionCompactEvent
      | undefined,
    owner: string,
  ) => void;
  requestCount: (turn: string) => number;
  takeReview: (
    turn: string,
    stamp: ReviewStamp,
  ) => ClassifierResult | undefined;
  clearReviewsExcept: (turn: string | undefined) => void;
  cancelReview: (turn: string, requestCount: number) => void;
  startReview: (
    turn: string,
    stamp: ReviewStamp,
    run: (signal: AbortSignal) => Promise<ClassifierResult>,
  ) => void;
  /** Runtime-only repeated-failure hold; never persisted. */
  escalation: () => EscalationState;
  setEscalation: (state: EscalationState) => void;
  resetAfterReload: (loaded: boolean) => void;
  dispose: () => void;
  readonly classifierCircuit: ReturnType<typeof createClassifierCircuit>;
  startClassifier: (
    key: string,
    config: RouterConfig,
    request: ClassifierRequest,
    run: (request: ClassifierRequest) => Promise<ClassifierResult>,
  ) => ClassifierFlightLease;
}

export const createClassifierFlightKey = (
  turn: string,
  profile: string,
  candidates: readonly RouteCandidate[],
  config: AdvisorConfig,
  policy: string,
): string =>
  JSON.stringify({
    turn,
    profile,
    policy,
    candidates: candidates.map((candidate) => candidate.id),
    model: config.model,
    timeoutMs: config.timeoutMs,
    confidenceThreshold: config.confidenceThreshold,
    probabilityThreshold: config.probabilityThreshold,
    maxStateTokens: config.maxStateTokens,
    context: config.context,
    maxRetries: config.maxRetries,
    temperature: config.temperature,
  });

export const waitForAbortable = async <T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> => {
  if (!signal) return promise;
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<T>((_, reject) => {
    onAbort = () =>
      reject(
        signal.reason ??
          new DOMException('The operation was aborted.', 'AbortError'),
      );
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
};

const startClassifierFlight = (
  pending: Map<string, ClassifierFlight>,
  key: string,
  config: RouterConfig,
  request: ClassifierRequest,
  run: (request: ClassifierRequest) => Promise<ClassifierResult>,
): ClassifierFlightLease => {
  const existing = pending.get(key);
  const shared = existing?.config === config;
  if (!shared) existing?.controller.abort();
  const controller = shared ? existing.controller : new AbortController();
  const flight: ClassifierFlight = shared
    ? existing
    : {
        config,
        controller,
        waiters: 0,
        promise: run({
          ...request,
          signal: controller.signal,
        }),
      };
  flight.waiters += 1;
  pending.set(key, flight);
  const cleanup = () => {
    if (pending.get(key) === flight) pending.delete(key);
  };
  if (!shared) void flight.promise.then(cleanup, cleanup);
  return {
    promise: flight.promise,
    shared,
    release: () => {
      flight.waiters -= 1;
      if (flight.waiters === 0) {
        cleanup();
        controller.abort();
      }
    },
  };
};

export const createProviderTurnCache = (): ProviderTurnCache => {
  const continuations = new Map<string, ContinuationRecord>();
  const advisedTurns = new Map<string, AdvisedTurnRecord>();
  const pendingClassifierFlights = new Map<string, ClassifierFlight>();
  const classifierCircuit = createClassifierCircuit();
  const learning = createProviderLearning();
  let classifierOwner: string | undefined;
  const turnRequests = new Map<string, number>();
  const controlUsers = new Map<string, ControlRetry | null>();
  let overflow: PendingOverflow | undefined;
  const reviews = new Map<string, BackgroundReview>();
  let escalation: EscalationState = {};
  let streamEpoch = 0;
  let generationEpoch = 0;
  let goalEpoch = 0;
  let goal:
    | {
        turn: string;
        owner: string;
        branch: readonly string[];
        profile: string;
        config: RouterConfig;
        text: ClassifierTextExcerpt;
      }
    | undefined;
  const rememberBounded = <T>(map: Map<string, T>, key: string, value: T) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_TURN_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  // Same-config reload ends routing state, not a native continuation that
  // already yielded a tool call (or is still generating it).
  const resetAfterReload = (loaded: boolean) => {
    for (const flight of pendingClassifierFlights.values())
      flight.controller.abort();
    for (const review of reviews.values()) review.controller.abort();
    pendingClassifierFlights.clear();
    reviews.clear();
    advisedTurns.clear();
    goal = undefined;
    goalEpoch += 1;
    if (loaded) {
      learning.reset();
      classifierCircuit.reset();
      classifierOwner = undefined;
      overflow = undefined;
      escalation = {};
    }
  };
  return {
    learning,
    classifierCircuit,
    beginStream: () => {
      const epoch = ++streamEpoch;
      let generating = false;
      return {
        beginGeneration: () => {
          generating = true;
          // Advice can finish out of order; never let a late waiter reclaim publication.
          generationEpoch = Math.max(generationEpoch, epoch);
        },
        isLatest: () => epoch === (generating ? generationEpoch : streamEpoch),
      };
    },
    beginGoal: (turn, previousTurn, owner, branch, profile, config) => {
      if (classifierOwner !== owner) {
        classifierCircuit.reset();
        escalation = {};
        classifierOwner = owner;
      }
      goalEpoch += 1;
      const compatible =
        !!turn &&
        !!owner &&
        goal?.owner === owner &&
        (goal?.turn === turn || goal?.turn === previousTurn) &&
        branch.length > 0 &&
        branch.every((id) => !!id) &&
        goal?.config === config &&
        goal.profile === profile &&
        goal.branch.length > 0 &&
        goal.branch.every((id, index) => branch[index] === id);
      const current = compatible && goal?.turn === turn ? goal.text : undefined;
      const previous =
        compatible && goal?.turn !== turn ? goal?.text : undefined;
      if (!current) goal = undefined;
      return {
        epoch: goalEpoch,
        turn,
        owner,
        branch: [...branch],
        profile,
        config,
        current,
        previous,
      };
    },
    finishGoal: (scope, text) => {
      if (
        scope.epoch !== goalEpoch ||
        !scope.turn ||
        !scope.owner ||
        !scope.branch.length ||
        !scope.branch.every((id) => !!id)
      )
        return;
      goal = text
        ? {
            turn: scope.turn,
            owner: scope.owner,
            branch: [...scope.branch],
            profile: scope.profile,
            config: scope.config,
            text,
          }
        : undefined;
    },
    continuationFor: (turn) => continuations.get(turn),
    deleteContinuation: (turn) => continuations.delete(turn),
    rememberContinuation: (record) =>
      rememberBounded(continuations, record.turn, record),
    hasAdvisedDecision: (turn) => advisedTurns.has(turn),
    deleteAdvisedDecision: (turn, config) => {
      if (advisedTurns.get(turn)?.config === config) advisedTurns.delete(turn);
    },
    rememberAdvisedDecision: (turn, decision, policy, config, plan) =>
      rememberBounded(advisedTurns, turn, { policy, config, decision, plan }),
    reusableAdvisedDecision: (turn, policy, config, plans) => {
      const record = advisedTurns.get(turn);
      if (!record) return undefined;
      const available = plans.some(
        (plan) =>
          plan.id === record.plan.id &&
          plan.attempts.some(
            (pair) =>
              pair.tier === record.decision.tier &&
              pair.model === record.decision.targetLabel &&
              pair.thinking === record.decision.thinking,
          ),
      );
      if (record.policy !== policy || record.config !== config || !available) {
        advisedTurns.delete(turn);
        return undefined;
      }
      return {
        decision: {
          ...record.decision,
          reuse: 'same-turn',
          timestamp: Date.now(),
        },
        plan: record.plan,
      };
    },
    // Summarization may issue multiple router streams. Only a matched pair of
    // native overflow events can advance the claim past those streams.
    onCompaction: (event, owner) => {
      const pending = overflow;
      overflow = undefined;
      if (
        !pending ||
        pending.owner !== owner ||
        event?.reason !== 'overflow' ||
        event.willRetry !== true
      )
        return;
      if (event.type === 'session_before_compact') {
        const edit = event.branchEntries.at(-1);
        if (
          !pending.started &&
          pending.retry.epoch === streamEpoch &&
          event.signal?.aborted === false &&
          edit?.type === 'context_edit' &&
          edit.replacement === null
        ) {
          pending.started = {
            attemptId: edit.targetId,
            editId: edit.id,
            signal: event.signal,
          };
          overflow = pending;
        }
        return;
      }
      const started = pending.started;
      if (!started || started.signal.aborted) return;
      rememberBounded(controlUsers, pending.key, {
        ...pending.retry,
        epoch: streamEpoch,
        compaction: {
          attemptId: started.attemptId,
          editId: started.editId,
          id: event.compactionEntry.id,
        },
      });
    },
    // A trailing custom message can change the turn digest without a new user.
    claimControlUser: ({
      owner,
      entryId,
      tailId,
      branch,
      config,
      profile,
      omitted,
    }) => {
      const key = JSON.stringify([owner, entryId]);
      const previous = controlUsers.get(key);
      if (omitted) {
        // Only Pi's next dispatch with one newly omitted failed attempt can
        // reuse the intent. Never release the native claim for a duplicate.
        if (
          !previous ||
          previous.epoch + 1 !== streamEpoch ||
          previous.compaction?.id !== omitted.compaction?.id ||
          previous.compaction?.editId !== omitted.compaction?.editId ||
          (previous.compaction &&
            previous.compaction.attemptId !== omitted.id) ||
          previous.tailId !== tailId ||
          previous.config !== config ||
          previous.profile !== profile ||
          previous.count + 1 !== omitted.count ||
          previous.errorDigest !== opaqueId(omitted.message.errorMessage) ||
          branch.indexOf(omitted.id) < previous.length ||
          opaqueId(branch.slice(0, previous.length)) !== previous.ancestry
        )
          return false;
      } else if (previous !== undefined) return false;
      rememberBounded(controlUsers, key, null);
      return {
        retry: previous?.intent,
        onControlFailure: ({ keyword, source }, error, isOverflow) => {
          const retry = {
            epoch: streamEpoch,
            tailId,
            config,
            profile,
            length: branch.length,
            ancestry: opaqueId(branch),
            count: omitted?.count ?? 0,
            errorDigest: opaqueId(error),
            intent: { keyword, ...(source ? { source } : {}) },
          };
          if (!isOverflow) rememberBounded(controlUsers, key, retry);
          else if (!previous?.compaction) overflow = { owner, key, retry };
        },
      };
    },
    requestCount: (turn) => {
      const count = (turnRequests.get(turn) ?? 0) + 1;
      rememberBounded(turnRequests, turn, count);
      return count;
    },
    takeReview: (turn, stamp) => {
      const review = reviews.get(turn);
      if (!review) return undefined;
      if (
        review.identity !== stamp.identity ||
        stamp.contextLength < review.contextLength ||
        stamp.prefixDigest(review.contextLength) !== review.contextDigest ||
        stamp.requestCount - review.startedAtRequest !== 1 ||
        review.signal.aborted ||
        stamp.signal?.aborted ||
        !review.branch.length ||
        !review.branch.every((id, index) => stamp.branch[index] === id)
      ) {
        review.controller.abort();
        reviews.delete(turn);
        return undefined;
      }
      if (!review.result) {
        review.controller.abort();
        reviews.delete(turn);
        return undefined;
      }
      reviews.delete(turn);
      // New evidence can resume implementation; an earlier cheap phase cannot authorize it.
      if (
        stamp.contextDigest !== review.contextDigest &&
        review.result.diagnostics.phaseOutcome === 'selected'
      ) {
        const { advice, diagnostics } = review.result;
        return {
          ...(advice && diagnostics.activity !== 'ops'
            ? {
                advice: {
                  ...advice,
                  activity:
                    diagnostics.activityOutcome === 'selected' &&
                    isRouterActivity(diagnostics.activity)
                      ? diagnostics.activity
                      : undefined,
                },
              }
            : {}),
          diagnostics: {
            ...diagnostics,
            ...(diagnostics.activity === 'ops'
              ? { outcome: 'uncertain' as const }
              : {}),
            phase: undefined,
            phaseConfidence: undefined,
            phaseOutcome: 'uncertain',
            phaseResponseIssue: undefined,
          },
        };
      }
      return review.result;
    },
    cancelReview: (turn, requestCount) => {
      const review = reviews.get(turn);
      if (review?.startedAtRequest === requestCount) {
        review.controller.abort();
        reviews.delete(turn);
      }
    },
    clearReviewsExcept: (turn) => {
      for (const [key, review] of reviews)
        if (key !== turn) {
          review.controller.abort();
          reviews.delete(key);
        }
    },
    startReview: (turn, stamp, run) => {
      if (stamp.signal?.aborted) return;
      const existing = reviews.get(turn);
      if (
        existing?.identity === stamp.identity &&
        existing.startedAtRequest === stamp.requestCount
      )
        return;
      existing?.controller.abort();
      const controller = new AbortController();
      const signal = stamp.signal
        ? AbortSignal.any([controller.signal, stamp.signal])
        : controller.signal;
      const review: BackgroundReview = {
        contextLength: stamp.contextLength,
        contextDigest: stamp.contextDigest,
        identity: stamp.identity,
        branch: [...stamp.branch],
        startedAtRequest: stamp.requestCount,
        controller,
        signal,
      };
      reviews.delete(turn);
      reviews.set(turn, review);
      while (reviews.size > MAX_TURN_CACHE_ENTRIES) {
        const oldest = reviews.keys().next().value;
        if (oldest === undefined) break;
        reviews.get(oldest)?.controller.abort();
        reviews.delete(oldest);
      }
      void run(signal).then(
        (result) => {
          if (reviews.get(turn) === review && !signal.aborted)
            review.result = result;
        },
        () => {
          if (reviews.get(turn) === review) reviews.delete(turn);
        },
      );
    },
    resetAfterReload,
    dispose: () => {
      resetAfterReload(true);
      continuations.clear();
      turnRequests.clear();
      controlUsers.clear();
      generationEpoch = ++streamEpoch;
    },
    escalation: () => escalation,
    setEscalation: (state) => {
      escalation = state;
    },
    startClassifier: (key, config, request, run) =>
      startClassifierFlight(
        pendingClassifierFlights,
        key,
        config,
        request,
        run,
      ),
  };
};
