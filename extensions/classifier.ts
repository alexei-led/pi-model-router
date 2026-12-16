import { createHash, randomUUID } from 'node:crypto';
import {
  activityForPhase,
  buildChoicePayload,
  parseActivity,
  parseAdvice,
  parseContinuity,
  parsePhase,
  selectRoute,
  validCandidates,
} from './choice';
import { advisorForProfile, normalizeAdvisorConfig } from './config';
import { MAX_CLASSIFIER_ESTIMATED_REQUEST_TOKENS } from './constants';
import {
  buildClassifierContext,
  estimateClassifierRequestTokens,
  estimateClassifierTextTokens,
} from './context';
import { isRouterActivity, parseCanonicalModelRef } from './domain';
import type { ClassifierCircuitScope } from './privacy/classifier-circuit';
import { maskClassifierText } from './privacy/classifier-text';
import type {
  AdvisorConfig,
  ClassifierDependencies,
  ClassifierDiagnostics,
  ClassifierOutcome,
  ClassifierRegistry,
  ClassifierRequest,
  ClassifierResult,
} from './types';

export { createClassifierCircuit } from './privacy/classifier-circuit';

const MAX_RESPONSE_BYTES = 65536;

const readResponse = async (
  response: Response,
  signal: AbortSignal,
): Promise<unknown> => {
  if (!response.body) return undefined;
  signal.throwIfAborted();
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) return undefined;
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
};

/** Pi resolves classifier implementations and auth; the router bounds and validates advice. */
export const runClassifierDetailed = async (
  rawConfig: AdvisorConfig | undefined,
  request: ClassifierRequest,
  registry: ClassifierRegistry,
  dependencies: ClassifierDependencies & {
    circuit?: ClassifierCircuitScope;
  } = {},
): Promise<ClassifierResult> => {
  const now = dependencies.now ?? (() => performance.now());
  const start = now();
  let metrics: Omit<ClassifierDiagnostics, 'outcome' | 'latencyMs'> = {
    startedAt: Date.now(),
  };
  const result = (
    outcome: ClassifierOutcome,
    advice?: ClassifierResult['advice'],
    goalRelation?: ClassifierResult['goalRelation'],
  ): ClassifierResult => ({
    ...(advice ? { advice } : {}),
    ...(goalRelation ? { goalRelation } : {}),
    diagnostics: { ...metrics, outcome, latencyMs: Math.max(0, now() - start) },
  });
  const controller = new AbortController();
  let failure: ClassifierOutcome = 'network-error';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    failure = 'cancelled';
    controller.abort();
  };
  try {
    if (request.signal?.aborted) return result('cancelled');
    const config = normalizeAdvisorConfig(
      advisorForProfile(rawConfig, request.profile),
      [],
    );
    const activeGoal =
      request.activeGoal && typeof request.activeGoal.text === 'string'
        ? {
            text: maskClassifierText(request.activeGoal.text),
            truncated: request.activeGoal.truncated,
          }
        : undefined;
    if (
      !config?.enabled ||
      !request.profile?.models.includes(config.model) ||
      (request.askContinuity && !request.activityCandidates) ||
      (request.activeGoal !== undefined &&
        (!activeGoal ||
          typeof activeGoal.truncated !== 'boolean' ||
          estimateClassifierTextTokens(activeGoal.text) >
            Math.min(256, Math.floor(config.maxStateTokens / 4)))) ||
      !request.context ||
      !Array.isArray(request.context.messages) ||
      !validCandidates(request.candidates) ||
      (request.askRoute === false &&
        (request.candidates.length !== 1 ||
          !request.activityCandidates?.length)) ||
      (request.activityCandidates !== undefined &&
        (request.activityCandidates.length === 0 ||
          request.activityCandidates.some(
            (entry) =>
              !isRouterActivity(entry.activity) ||
              !validCandidates([entry.candidate]),
          )))
    )
      return result('unavailable');
    const deadline = Math.min(
      request.routingDeadline,
      start + config.timeoutMs,
    );
    if (!Number.isFinite(deadline) || deadline <= now())
      return result('deadline');
    const { provider, modelId } = parseCanonicalModelRef(config.model);
    const model = registry.findOfType('classifier', provider, modelId);
    if (
      model?.type !== 'classifier' ||
      model.provider !== provider ||
      model.id !== modelId ||
      !model.input.includes('text')
    )
      return result('unavailable');
    const selectedContext = buildClassifierContext(
      request.context,
      config.maxStateTokens -
        (activeGoal ? estimateClassifierTextTokens(activeGoal.text) : 0),
      config.context,
      request.notificationIndices,
    );
    const context = buildChoicePayload(
      selectedContext.state,
      request.candidates,
      request.activityCandidates,
      request.askRoute,
      activeGoal,
      request.askContinuity,
    );
    metrics = {
      ...metrics,
      model: config.model,
      timeoutMs: config.timeoutMs,
      threshold: config.confidenceThreshold,
      probabilityThreshold: config.probabilityThreshold,
      candidateCount: request.candidates.length,
      context: selectedContext.metrics,
      estimatedInputTokens: estimateClassifierRequestTokens(
        JSON.stringify(context),
      ),
    };
    if (
      (metrics.estimatedInputTokens ?? 0) >
        MAX_CLASSIFIER_ESTIMATED_REQUEST_TOKENS ||
      (model.contextWindow > 0 &&
        (metrics.estimatedInputTokens ?? 0) > model.contextWindow)
    )
      return result('input-too-large');
    const remaining = deadline - now();
    if (remaining <= 0) return result('deadline');
    const stopped = new Promise<ClassifierResult>((resolve) =>
      controller.signal.addEventListener(
        'abort',
        () => resolve(result(failure)),
        { once: true },
      ),
    );
    request.signal?.addEventListener('abort', abort, { once: true });
    if (request.signal?.aborted) abort();
    timer = setTimeout(() => {
      failure = 'deadline';
      controller.abort();
    }, remaining);
    const boundedFetch: typeof fetch = async (input, init) => {
      controller.signal.throwIfAborted();
      failure = 'network-error';
      metrics.attempts = (metrics.attempts ?? 0) + 1;
      const signal = init?.signal
        ? AbortSignal.any([controller.signal, init.signal])
        : controller.signal;
      const response = await (dependencies.fetch ?? fetch)(input, {
        ...init,
        signal,
        redirect: 'error',
      });
      metrics.httpStatus = response.status;
      if (!response.ok) {
        // Keep status/retry headers, never pass secret-bearing error bodies into Pi diagnostics.
        void response.body?.cancel().catch(() => undefined);
        failure = 'http-error';
        return new Response(null, {
          status: response.status,
          headers: response.headers,
        });
      }
      failure = 'invalid-response';
      const raw = await readResponse(response, signal);
      controller.signal.throwIfAborted();
      return new Response(JSON.stringify(raw ?? null), {
        status: response.status,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const work = async (): Promise<ClassifierResult> => {
      metrics.requestId = randomUUID();
      metrics.attempts = 0;
      const classified = await registry.classify(model, context, {
        signal: controller.signal,
        maxRetries: config.maxRetries,
        fetch: boundedFetch,
        ...(config.temperature !== undefined
          ? { temperature: config.temperature }
          : {}),
      });
      if (controller.signal.aborted) return result(failure);
      if (now() >= deadline) return result('deadline');
      if (!classified) return result('invalid-response');
      if (classified.stopReason === 'stop') failure = 'invalid-response';
      for (const [field, tokens] of [
        ['actualInputTokens', classified.usage?.input],
        ['actualOutputTokens', classified.usage?.output],
      ] as const)
        if (
          typeof tokens === 'number' &&
          Number.isSafeInteger(tokens) &&
          tokens >= 0
        )
          metrics[field] = tokens;
      const cost = classified.usage?.cost.total;
      if (
        typeof cost === 'number' &&
        Number.isFinite(cost) &&
        cost >= 0 &&
        (cost > 0 || model.cost.input > 0 || model.cost.output > 0)
      )
        metrics.costUsd = cost;
      if (classified.stopReason !== 'stop')
        return result(
          classified.stopReason === 'aborted'
            ? 'cancelled'
            : metrics.attempts
              ? failure
              : 'unavailable',
        );
      const relation = request.askContinuity
        ? parseContinuity(classified, config.confidenceThreshold)
        : undefined;
      if (request.askContinuity && request.activeGoal && !relation)
        return result('uncertain');
      const activity = request.activityCandidates
        ? parseActivity(classified, config.confidenceThreshold)
        : undefined;
      if (activity) {
        metrics.activity = activity.choice;
        metrics.activityConfidence = activity.confidence;
        metrics.activityOutcome = activity.outcome;
        metrics.activityResponseIssue = activity.issue;
      }
      const phase = request.activityCandidates
        ? parsePhase(classified, config.confidenceThreshold)
        : undefined;
      const notifications = new Set(request.notificationIndices);
      const latestUser = request.context.messages.findLastIndex(
        (message, index) =>
          message.role === 'user' && !notifications.has(index),
      );
      // Unassociated progress cannot justify a cheaper phase route.
      const hasLaterNotification = [...notifications].some(
        (index) => index > latestUser,
      );
      if (phase) {
        metrics.phase = phase.choice;
        metrics.phaseConfidence = phase.confidence;
        metrics.phaseOutcome = phase.outcome;
        metrics.phaseResponseIssue = phase.issue;
      }
      const onlyCandidate = request.candidates[0];
      const parsed =
        request.askRoute === false && onlyCandidate
          ? {
              candidate: onlyCandidate,
              confidence: 1,
              probability: 1,
              probabilities: { [onlyCandidate.id]: 1 },
            }
          : parseAdvice(classified, request.candidates);
      if (typeof parsed === 'string') {
        metrics.responseIssue = parsed;
        return result('invalid-response');
      }
      if (request.askRoute !== false) {
        metrics.choice = parsed.candidate?.tier ?? 'uncertain';
        metrics.confidence = parsed.confidence;
        metrics.probability = parsed.probability;
      }
      const selected = selectRoute(
        parsed,
        request.candidates,
        request.baselineTier,
        config,
      );
      if (!selected) return result('uncertain');
      metrics.selectedTier = selected.candidate.tier;
      if (request.askRoute !== false) {
        metrics.selectionBasis = selected.basis;
        metrics.routeProbability = selected.routeProbability;
      }
      const effectiveActivity = activityForPhase(
        activity?.activity,
        hasLaterNotification ? undefined : phase?.phase,
      );
      // An ops goal alone does not establish bounded execution. Initial uncertainty
      // uses baseline; a continuation review retains its validated incumbent.
      if (activity?.activity === 'ops' && !effectiveActivity)
        return result('uncertain');
      return result(
        'selected',
        {
          ...(effectiveActivity ? { activity: effectiveActivity } : {}),
          candidateId: selected.candidate.id,
          confidence: parsed.confidence,
          latencyMs: Math.max(0, now() - start),
        },
        relation,
      );
    };
    const scope = dependencies.circuit;
    if (controller.signal.aborted || (scope && !scope.isCurrent()))
      return result('cancelled');
    const identity = () =>
      createHash('sha256')
        .update(
          JSON.stringify([scope?.profileName, rawConfig, request.profile]),
        )
        .digest('hex');
    const key = scope ? identity() : '';
    const finish = scope?.breaker.begin(scope.config, key, now);
    if (scope && !finish) return result('unavailable');
    let observation: ClassifierDiagnostics | undefined;
    try {
      const output = await Promise.race([work(), stopped]).catch(() =>
        result(failure),
      );
      if (
        scope &&
        !request.signal?.aborted &&
        scope.isCurrent() &&
        identity() === key
      )
        observation = output.diagnostics;
      return output;
    } finally {
      finish?.(observation);
    }
  } catch {
    return result(failure);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    request.signal?.removeEventListener('abort', abort);
    controller.abort();
  }
};
