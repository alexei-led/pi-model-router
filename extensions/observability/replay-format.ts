import {
  isObjectRecord,
  isRouterActivity,
  isRouterMode,
  isRouterTier,
  isThinkingLevel,
} from '../domain';
import type { EngineCandidate } from '../engine/candidates';
import type { Ballot } from '../engine/movement';
import {
  type EngineInput,
  type EngineVotes,
  engineRoutes,
  validEngineMatrix,
} from '../engine/selection';
import {
  ROUTER_ACTIVITIES,
  ROUTER_TIERS,
  type RouterSwitchPolicy,
} from '../types';

export const MAX_CAPTURES = 128;
const MAX_CANDIDATES = ROUTER_TIERS.length * (ROUTER_ACTIVITIES.length + 1);
export const MAX_BYTES = 2 * 1024 * 1024;

// Only settings consumed by the selector. Pricing and matrix construction are fixed.
type MovementPolicy = Partial<
  Pick<
    RouterSwitchPolicy,
    | 'stability'
    | 'upgradeVotes'
    | 'downgradeVotes'
    | 'downgradeMass'
    | 'minDwellRequests'
    | 'strongAdviceConfidence'
  >
>;

export interface Alternative {
  engine?: EngineInput['engine'];
  mode?: EngineInput['mode'];
  policy?: MovementPolicy;
  coldCreditCapUsd?: number;
}

type CapturePolicy = MovementPolicy & Pick<RouterSwitchPolicy, 'returnRule'>;

export interface Capture {
  input: Omit<EngineInput, 'scope' | 'votes' | 'policy'> & {
    votes?: Omit<EngineVotes, 'scope'> | undefined;
    policy?: CapturePolicy | undefined;
  };
  selectedId: string;
  tableCostHeld?: boolean | undefined;
  fallback?: boolean | undefined;
  modelMismatch?: boolean | undefined;
  contextTruncated?: boolean | undefined;
}

interface Replay {
  version: 1;
  truncated: boolean;
  captures: Capture[];
}

type Check = (value: unknown) => boolean;
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const oneOf =
  (...allowed: string[]): Check =>
  (value) =>
    typeof value === 'string' && allowed.includes(value);
const flag = (value: unknown) => typeof value === 'boolean';
const range =
  (min: number, max: number): Check =>
  (value) =>
    typeof value === 'number' && value >= min && value <= max;
const integer =
  (min: number, max: number): Check =>
  (value) =>
    Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;

// Closed records: reject unknown fields at every level, including policy overrides.
const fields = <T>(checks: Record<keyof T, Check>) => {
  const keys = Object.keys(checks) as (keyof T)[];
  return (value: unknown): value is T =>
    isObjectRecord(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every((key) => Object.hasOwn(checks, key)) &&
    keys.every((key) => checks[key](value[String(key)]));
};

const probability = optional(range(0, 1));
const movementChecks = {
  stability: optional(flag),
  upgradeVotes: optional(integer(1, 100)),
  downgradeVotes: optional(integer(1, 100)),
  downgradeMass: probability,
  strongAdviceConfidence: probability,
  minDwellRequests: optional(integer(0, 1000)),
};
const policy = fields<MovementPolicy>(movementChecks);
const capturePolicy = fields<CapturePolicy>({
  ...movementChecks,
  returnRule: optional(oneOf('off', 'shadow', 'apply')),
});
const engine = oneOf('table', 'shadow', 'auto');
const cap = optional(range(0, 1_000_000));
export const isAlternative = fields<Alternative>({
  engine: optional(engine),
  mode: optional(isRouterMode),
  coldCreditCapUsd: cap,
  policy: optional(policy),
});

const use = optional(oneOf('normal', 'excluded', 'recovery-only'));
const price = optional(range(0, Number.MAX_SAFE_INTEGER));
const isCandidate = fields<EngineCandidate>({
  id: (value) => typeof value === 'string',
  primaryId: (value) => typeof value === 'string',
  modelId: optional((value) => typeof value === 'string'),
  effort: optional(isThinkingLevel),
  tier: isRouterTier,
  cell: optional(isRouterActivity),
  activityEligible: optional(flag),
  autoUse: optional(
    fields<NonNullable<EngineCandidate['autoUse']>>({
      cost: use,
      balanced: use,
      quality: use,
    }),
  ),
  billing: optional(oneOf('credits', 'plan', 'unknown')),
  quotaHeld: optional(flag),
  warm: optional(flag),
  coldFirstUsd: price,
  horizonUpperUsd: price,
  horizonDeltaUsd: optional(
    range(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  ),
  intercomInputUsd: price,
  intercomConfidence: probability,
  shortDeltaUsd: optional(
    range(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  ),
  score: optional(range(0, 3)),
});

export const boundedMatrix = (value: unknown): value is readonly unknown[] =>
  Array.isArray(value) && value.length > 0 && value.length <= MAX_CANDIDATES;

const id = (value: unknown) =>
  typeof value === 'string' && /^c(?:0|[1-9]\d?)$/u.test(value);
const ballot = optional(
  fields<Ballot>({
    incumbentId: id,
    targetId: id,
    direction: oneOf('up', 'down'),
    count: integer(1, 100),
  }),
);
const input = fields<Capture['input']>({
  engine,
  mode: isRouterMode,
  candidates: (value) => boundedMatrix(value) && value.every(isCandidate),
  fallbackIncumbent: optional(isCandidate),
  tableId: id,
  continuing: flag,
  incumbentId: optional(id),
  intercomCache: optional(
    fields<NonNullable<EngineInput['intercomCache']>>({
      referenceId: id,
      limitUsd: range(0, Number.MAX_SAFE_INTEGER),
    }),
  ),
  dwellRequests: integer(0, Number.MAX_SAFE_INTEGER),
  coldCreditCapUsd: cap,
  policy: optional(capturePolicy),
  bypass: optional(
    oneOf(
      'pin',
      'budget',
      'invalid-continuation',
      'control',
      'recovery',
      'native',
      'reuse',
      'no-advice',
    ),
  ),
  votes: optional(
    fields<Omit<EngineVotes, 'scope'>>({
      sequence: integer(0, 0),
      table: ballot,
      auto: ballot,
    }),
  ),
  advice: optional(
    fields<NonNullable<EngineInput['advice']>>({
      sequence: integer(0, 1),
      tier: isRouterTier,
      activity: optional(isRouterActivity),
      topChoiceConfidence: probability,
      routeProbability: probability,
      semanticProgress: optional(flag),
      shortWork: optional(flag),
    }),
  ),
});
const capture = fields<Capture>({
  input,
  selectedId: id,
  tableCostHeld: optional(flag),
  fallback: optional(flag),
  modelMismatch: optional(flag),
  contextTruncated: optional(flag),
});
export const isCapture = (value: unknown): value is Capture => {
  if (!capture(value) || !validEngineMatrix(value.input)) return false;
  const { incumbentId, tableId, continuing, votes } = value.input;
  const routes = engineRoutes(value.input);
  const primaries = new Set<string>();
  const models = new Set<string>();
  for (const [index, candidate] of routes.entries()) {
    if (candidate.id !== `c${index}`) return false;
    if (
      !primaries.has(candidate.primaryId) &&
      candidate.primaryId !== `p${primaries.size}`
    )
      return false;
    primaries.add(candidate.primaryId);
    if (candidate.modelId !== undefined) {
      if (
        !models.has(candidate.modelId) &&
        candidate.modelId !== `m${models.size}`
      )
        return false;
      models.add(candidate.modelId);
    }
  }
  const known = (key: string) => routes.some(({ id }) => id === key);
  if (!known(tableId) || !known(value.selectedId)) return false;
  if (!continuing) return incumbentId === undefined && votes === undefined;
  if (!incumbentId || !known(incumbentId)) return false;
  return [votes?.table, votes?.auto].every(
    (prior) =>
      !prior ||
      (prior.incumbentId === incumbentId &&
        prior.targetId !== incumbentId &&
        known(prior.targetId)),
  );
};

export const isReplay = fields<Replay>({
  version: (version) => version === 1,
  truncated: flag,
  captures: (rows) =>
    Array.isArray(rows) &&
    rows.length > 0 &&
    rows.length <= MAX_CAPTURES &&
    rows.every(isCapture),
});
