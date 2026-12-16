import {
  type ClassifierApi,
  type ClassifierModel,
  calculateCost,
} from '@earendil-works/pi-ai';
import { runClassifierDetailed } from '../../../extensions/classifier';
import {
  normalizeAdvisorConfig,
  normalizeClassifierRef,
} from '../../../extensions/config';
import { DEFAULT_CLASSIFIER_CONTEXT } from '../../../extensions/constants';
import { parseCanonicalModelRef } from '../../../extensions/domain';
import type {
  ClassifierRegistry,
  ClassifierResult,
  RouterConfig,
} from '../../../extensions/types';
import { corpus, replayRegistry, requestFor, scriptedAnswers } from './corpus';

const summary = (
  fixture: (typeof corpus)[number],
  result: ClassifierResult,
) => {
  const d = result.diagnostics;
  return {
    id: fixture.id,
    outcome: d.outcome,
    issue: d.responseIssue,
    tier: d.selectedTier,
    goal: d.activity,
    phase: d.phase,
    activity: result.advice?.activity,
    relation: result.goalRelation,
    agreement:
      fixture.tier === 'uncertain'
        ? d.outcome === 'uncertain' &&
          d.choice === 'uncertain' &&
          d.activity === 'uncertain' &&
          d.phase === 'uncertain' &&
          !result.goalRelation
        : d.outcome === 'selected' &&
          d.selectedTier === fixture.tier &&
          d.activityOutcome === 'selected' &&
          d.activity === fixture.goal &&
          d.phaseOutcome === 'selected' &&
          d.phase === fixture.phase &&
          result.goalRelation === fixture.relation,
    toolResults: d.context?.toolResults,
  };
};
const context = { ...DEFAULT_CLASSIFIER_CONTEXT, toolResults: 'last' as const };

export const replayClassifier = async () => {
  const model = 'synthetic/offline';
  const config = normalizeAdvisorConfig(
    { enabled: true, model, context, maxRetries: 0 },
    [],
  );
  const rows = [];
  for (const fixture of corpus) {
    const result = await runClassifierDetailed(
      config,
      requestFor(fixture, { models: [model] }, performance.now() + 3000),
      replayRegistry(scriptedAnswers(fixture)),
    );
    rows.push(summary(fixture, result));
  }
  const invalid = [];
  const first = corpus[0];
  if (!first) throw new Error('Empty corpus');
  for (const choice of ['unlisted', 'uncertain']) {
    const result = await runClassifierDetailed(
      config,
      requestFor(first, { models: [model] }, performance.now() + 3000),
      replayRegistry({
        route: {
          type: 'choice',
          choice,
          confidence: 1,
          probabilities: { [choice]: 0.1 },
        },
      }),
    );
    invalid.push({
      outcome: result.diagnostics.outcome,
      issue: result.diagnostics.responseIssue,
    });
  }
  return { mode: 'scripted-replay', rows, invalid };
};

// Only single-request, input-only catalog scenarios. Classify has no output cap.
const reserveUsd = (model: ClassifierModel<ClassifierApi>) => {
  const { cost, contextWindow: input } = model;
  if (
    !['typesafe-system-one', 'cloudflare-workers-ai-system-one'].includes(
      model.api,
    ) ||
    !Number.isSafeInteger(input) ||
    input <= 0 ||
    !cost ||
    !Number.isFinite(cost.input) ||
    cost.input <= 0 ||
    cost.output !== 0 ||
    cost.cacheRead !== 0 ||
    cost.cacheWrite !== 0 ||
    cost.tiers !== undefined
  )
    return;
  const total = calculateCost(model, {
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }).total;
  return Number.isFinite(total) && total > 0 ? total : undefined;
};

interface ProbeOptions {
  live?: boolean;
  approve: string;
  maxRequests: number;
  maxUsd: number;
  signal?: AbortSignal;
}

/** Only callable with an existing Pi registry. Never accepts caller-supplied task text. */
export const probeClassifier = async (
  registry: ClassifierRegistry,
  config: RouterConfig,
  profileName: string,
  options: ProbeOptions,
) => {
  const { approve, maxRequests, maxUsd, signal } = options;
  const live = options.live === true;
  if (
    !Number.isSafeInteger(maxRequests) ||
    maxRequests < 1 ||
    maxRequests > corpus.length ||
    !Number.isFinite(maxUsd) ||
    maxUsd <= 0 ||
    maxUsd > 0.1
  )
    return { skipped: 'limits' } as const;
  if (
    !approve ||
    normalizeClassifierRef(approve) !== approve ||
    signal?.aborted
  )
    return { skipped: 'not-approved' } as const;
  const { provider, modelId } = parseCanonicalModelRef(approve);
  const deadline = performance.now() + 10_000;
  const rows = [];
  let reservedUsd = 0;
  for (const fixture of corpus.slice(0, maxRequests)) {
    if (signal?.aborted || performance.now() >= deadline) break;
    const { advisor } = config;
    const profile = config.profiles[profileName]?.advisor;
    if (
      !advisor ||
      (live && advisor.enabled !== true) ||
      advisor.model !== approve ||
      !Array.isArray(profile?.models) ||
      !profile.models.includes(approve)
    )
      return { skipped: 'not-approved', rows, reservedUsd } as const;
    const target = registry.findOfType('classifier', provider, modelId);
    if (
      target?.type !== 'classifier' ||
      target.provider !== provider ||
      target.id !== modelId ||
      !target.input.includes('text')
    )
      return { skipped: 'unavailable', rows, reservedUsd } as const;
    const cost = reserveUsd(target);
    if (cost === undefined || reservedUsd + cost > maxUsd)
      return { skipped: 'budget-or-unknown', rows, reservedUsd } as const;
    reservedUsd += cost;
    if (!live) continue;
    let sent = false;
    const result = await runClassifierDetailed(
      {
        ...advisor,
        context,
        maxRetries: 0,
        timeoutMs: Math.min(advisor.timeoutMs, 3000),
      },
      requestFor(fixture, profile, deadline, signal),
      {
        findOfType: () => target,
        classify: (model, questions, opts) => {
          const send = opts?.fetch;
          if (!send) throw new Error('Missing request guard');
          return registry.classify(model, questions, {
            ...opts,
            fetch: (input, init) => {
              if (sent || performance.now() >= deadline)
                throw new Error('Probe limit');
              sent = true;
              return send(input, init);
            },
          });
        },
      },
    );
    const d = result.diagnostics;
    rows.push({
      ...summary(fixture, result),
      costUsd: d.costUsd,
      latencyMs: d.latencyMs,
    });
    if (
      !['selected', 'uncertain'].includes(d.outcome) ||
      d.costUsd === undefined ||
      d.costUsd > cost
    )
      break;
  }
  return {
    mode: live ? 'live' : 'dry-run',
    maxRequests,
    rows,
    reservedUsd,
  };
};
