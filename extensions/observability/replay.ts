import { closeSync, openSync, writeFileSync } from 'node:fs';
import { isObjectRecord } from '../domain';
import type { EngineCandidate } from '../engine/candidates';
import type { Ballot } from '../engine/movement';
import {
  type EngineChoice,
  type EngineInput,
  engineRoutes,
  selectEngineRoute,
  validEngineMatrix,
} from '../engine/selection';
import type { EngineSnapshot } from '../engine/snapshot';
import {
  type ModelDefinition,
  ROUTER_MODES,
  type RoutingDecision,
} from '../types';
import {
  type Alternative,
  boundedMatrix,
  type Capture,
  isAlternative,
  isCapture,
  isReplay,
  MAX_BYTES,
  MAX_CAPTURES,
} from './replay-format';

type Outcome = Pick<
  RoutingDecision,
  | 'isGenerationFailed'
  | 'reviewOnly'
  | 'isFallback'
  | 'generation'
  | 'switchCost'
>;

const invalid = () => new Error('Invalid or oversized router replay.');
const sequence = (value: number) => Number.isSafeInteger(value) && value >= 0;

const autoUse = (source: ModelDefinition['autoUse']) => {
  if (!source) return source;
  const copy: NonNullable<ModelDefinition['autoUse']> = {};
  for (const mode of ROUTER_MODES) {
    const use = source[mode];
    if (use !== undefined) copy[mode] = use;
  }
  return copy;
};

// Retain equality only within this decision. Never copy routes, provider labels,
// real scopes, request counters or even the original opaque IDs into the buffer.
const capture = (
  { input, result }: EngineSnapshot,
  outcome?: Outcome,
): Capture | undefined => {
  const { candidates, incumbentId, policy, advice, scope } = input;
  if (
    !boundedMatrix(candidates) ||
    (input.fallbackIncumbent && !validEngineMatrix(input)) ||
    (policy !== undefined && !isObjectRecord(policy)) ||
    typeof scope !== 'string' ||
    !scope ||
    result.engine !== (input.engine ?? 'table')
  )
    return;
  const ids = new Map<string, string>();
  const primaries = new Map<string, string>();
  const models = new Map<string, string>();
  const project = (c: EngineCandidate): EngineCandidate => {
    if (
      (c.autoUse !== undefined && !isObjectRecord(c.autoUse)) ||
      typeof c.id !== 'string' ||
      !c.id ||
      ids.has(c.id) ||
      typeof c.primaryId !== 'string' ||
      !c.primaryId
    )
      throw invalid();
    const id = `c${ids.size}`;
    const primaryId = primaries.get(c.primaryId) ?? `p${primaries.size}`;
    ids.set(c.id, id);
    primaries.set(c.primaryId, primaryId);
    let modelId: string | undefined;
    if (c.modelId !== undefined) {
      if (typeof c.modelId !== 'string' || !c.modelId) throw invalid();
      modelId = models.get(c.modelId) ?? `m${models.size}`;
      models.set(c.modelId, modelId);
    }
    return {
      id,
      primaryId,
      modelId,
      effort: c.effort,
      tier: c.tier,
      cell: c.cell,
      activityEligible: c.activityEligible,
      score: c.score,
      billing: c.billing,
      quotaHeld: c.quotaHeld,
      warm: c.warm,
      coldFirstUsd: c.coldFirstUsd,
      horizonUpperUsd: c.horizonUpperUsd,
      horizonDeltaUsd: c.horizonDeltaUsd,
      shortDeltaUsd: c.shortDeltaUsd,
      intercomInputUsd: c.intercomInputUsd,
      intercomConfidence: c.intercomConfidence,
      autoUse: autoUse(c.autoUse),
    };
  };
  const cells = Array.from(candidates, project);
  const fallbackIncumbent =
    input.fallbackIncumbent && project(input.fallbackIncumbent);
  const selectedId = result.servedId && ids.get(result.servedId);
  const cacheReference =
    input.intercomCache && ids.get(input.intercomCache.referenceId);
  if (!selectedId || (input.intercomCache && !cacheReference)) return;
  const votes =
    input.continuing && input.votes?.scope === scope ? input.votes : undefined;
  if (
    (votes && !sequence(votes.sequence)) ||
    (advice && !sequence(advice.sequence))
  )
    return;
  // An inapplicable ballot can neither repeat nor be kept by the engine.
  const ballot = (prior?: Ballot): Ballot | undefined => {
    if (!prior || prior.incumbentId !== incumbentId) return;
    const target = ids.get(prior.targetId);
    const current = ids.get(prior.incumbentId);
    if (!target || !current) return;
    return {
      incumbentId: current,
      targetId: target,
      count: prior.count,
      direction: prior.direction,
    };
  };
  const row: Capture = {
    selectedId,
    tableCostHeld:
      outcome?.switchCost && outcome.switchCost.reason === 'cost-held',
    fallback: outcome && (outcome.isFallback ?? false),
    modelMismatch:
      outcome?.generation && (outcome.generation.modelMismatch ?? false),
    contextTruncated: outcome?.generation?.contextTruncated,
    input: {
      engine: result.engine,
      mode: input.mode,
      tableId: ids.get(input.tableId) ?? '',
      continuing: input.continuing,
      incumbentId: incumbentId === undefined ? undefined : ids.get(incumbentId),
      intercomCache:
        cacheReference && input.intercomCache
          ? {
              referenceId: cacheReference,
              limitUsd: input.intercomCache.limitUsd,
            }
          : undefined,
      dwellRequests: input.dwellRequests,
      bypass: input.bypass,
      coldCreditCapUsd: input.coldCreditCapUsd,
      policy: policy && {
        stability: policy.stability,
        minDwellRequests: policy.minDwellRequests,
        upgradeVotes: policy.upgradeVotes,
        downgradeVotes: policy.downgradeVotes,
        downgradeMass: policy.downgradeMass,
        returnRule: policy.returnRule,
        ...(policy.strongAdviceConfidence !== undefined
          ? { strongAdviceConfidence: policy.strongAdviceConfidence }
          : {}),
      },
      advice: advice && {
        sequence: votes && advice.sequence <= votes.sequence ? 0 : 1,
        tier: advice.tier,
        activity: advice.activity,
        topChoiceConfidence: advice.topChoiceConfidence,
        routeProbability: advice.routeProbability,
        semanticProgress: advice.semanticProgress,
        shortWork: advice.shortWork,
      },
      votes: votes && {
        sequence: 0,
        table: ballot(votes.table),
        auto: ballot(votes.auto),
      },
      candidates: cells,
      fallbackIncumbent,
    },
  };
  return isCapture(row) ? row : undefined;
};

const parse = (text: string) => {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES)
    throw invalid();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // SyntaxError can include part of the rejected input.
    value = undefined;
  }
  if (!isReplay(value)) throw invalid();
  return value;
};

const choice = (
  { proposedId, servedId, reason }: EngineChoice,
  candidates: EngineInput['candidates'],
) => ({
  proposedId,
  proposedTier: candidates.find((c) => c.id === proposedId)?.tier,
  servedId,
  servedTier: candidates.find((c) => c.id === servedId)?.tier,
  reason,
  held: servedId !== undefined && proposedId !== servedId,
});

const decide = (facts: Capture['input'], alternative: Alternative) => {
  const scope = 'replay';
  const input: EngineInput = {
    ...facts,
    engine: alternative.engine ?? facts.engine,
    mode: alternative.mode ?? facts.mode,
    coldCreditCapUsd: alternative.coldCreditCapUsd ?? facts.coldCreditCapUsd,
    policy: { ...facts.policy, ...alternative.policy },
    scope,
    votes: facts.votes && { ...facts.votes, scope },
  };
  const result = selectEngineRoute(input);
  const routes = engineRoutes(input);
  return {
    engine: result.engine,
    mode: input.mode,
    ...choice(result, routes),
    shadow: result.shadow && choice(result.shadow, routes),
  };
};

const compare = (text: string, alternative: unknown = {}) => {
  if (!isAlternative(alternative))
    throw new Error('Invalid router replay override.');
  const { captures, truncated } = parse(text);
  return {
    comparison: 'baseline-conditioned one-step only',
    limits:
      'Fixed candidates, Table route, prices, incumbent and prior evidence. Not a simulated history, quality evaluation or savings estimate.',
    truncated,
    steps: captures.map(
      ({
        input,
        selectedId,
        tableCostHeld,
        fallback,
        modelMismatch,
        contextTruncated,
      }) => {
        const baseline = decide(input, {});
        const changed = decide(input, alternative);
        const candidates = engineRoutes(input);
        return {
          selectedId,
          matchesRecorded: baseline.servedId === selectedId,
          baseline,
          alternative: changed,
          interventions: {
            bypass: input.bypass,
            tableCostHeld,
            fallback,
            modelMismatch,
            contextTruncated,
          },
          unknown: {
            outcome:
              fallback === undefined ||
              modelMismatch === undefined ||
              contextTruncated === undefined,
            advice: !input.advice,
            topChoiceConfidence:
              input.advice?.topChoiceConfidence === undefined,
            routeProbability: input.advice?.routeProbability === undefined,
            semanticProgress: input.advice?.semanticProgress === undefined,
            coldPrices: candidates.filter((c) => c.coldFirstUsd === undefined)
              .length,
            scores: candidates.filter((c) => c.score === undefined).length,
            prices: candidates.filter((c) => c.horizonUpperUsd === undefined)
              .length,
            deltas: candidates.filter((c) => c.horizonDeltaUsd === undefined)
              .length,
            billing: candidates.filter(
              (c) => !c.billing || c.billing === 'unknown',
            ).length,
          },
        };
      },
    ),
  };
};

const writeExclusive = (path: string, text: string): boolean => {
  try {
    const file = openSync(path, 'wx', 0o600);
    try {
      writeFileSync(file, text);
    } finally {
      closeSync(file);
    }
    return true;
  } catch {
    // File errors can include private paths. Never unlink by name on failure.
    return false;
  }
};

/** One recorder per runtime branch. Reset on owner/ancestry changes; never restore. */
const createRecorder = () => {
  const captures: Capture[] = [];
  let truncated = false;
  const encode = () => {
    const document = { version: 1, truncated, captures };
    if (!isReplay(document)) throw invalid();
    const text = JSON.stringify(document);
    if (Buffer.byteLength(text) > MAX_BYTES) throw invalid();
    return text;
  };
  return {
    get size() {
      return captures.length;
    },
    reset: () => {
      captures.length = 0;
      truncated = false;
    },
    /** Call only at a current successful terminal generation, not debug/review events. */
    record: (
      snapshot: EngineSnapshot | undefined,
      outcome?: Outcome,
    ): boolean => {
      if (!snapshot || outcome?.isGenerationFailed || outcome?.reviewOnly)
        return false;
      try {
        const row = capture(snapshot, outcome);
        if (!row) return false;
        if (captures.length === MAX_CAPTURES) {
          captures.shift();
          truncated = true;
        }
        captures.push(row);
        return true;
      } catch {
        // Observability failures must not interfere with successful generation.
        return false;
      }
    },
    encode,
    export: (path: string): number => {
      if (!captures.length) throw new Error('No router replay captures.');
      if (!writeExclusive(path, encode()))
        throw new Error(
          'Router replay export failed. Choose a new file in a writable directory.',
        );
      return captures.length;
    },
  };
};

export const routerReplay = {
  createRecorder,
  parse,
  compare,
  maxBytes: MAX_BYTES,
};
