import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type {
  ClassifierApi,
  ClassifierModel,
  Context,
} from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { EngineSnapshot } from './engine/snapshot';
import type { CapabilityRating } from './evidence/capability';
import type { DecisionObservation } from './observability/records';
import type { DecisionStats } from './observability/stats';

// Descending routing complexity; all tier iteration and ranking derives here.
export const ROUTER_TIERS = ['high', 'medium', 'low', 'micro'] as const;
export type RouterTier = (typeof ROUTER_TIERS)[number];
export const ROUTER_ACTIVITIES = [
  'code',
  'debug',
  'explore',
  'plan',
  'review',
  'ops',
  'docs',
] as const;
export type RouterActivity = (typeof ROUTER_ACTIVITIES)[number];
export const ROUTER_PHASES = [
  'produce',
  'reason',
  'verify',
  'execute',
  'report',
] as const;
export type RouterPhase = (typeof ROUTER_PHASES)[number];
export type ActivityRouting = 'on' | 'off';
export type RouterPin = RouterTier | 'auto';
export type RouterPinByProfile = Partial<Record<string, RouterTier>>;
export type RouterThinkingByTier = Partial<Record<RouterTier, ThinkingLevel>>;
export type RouterThinkingByProfile = Record<string, RouterThinkingByTier>;

export type EffortCacheSharing = 'shared' | 'separate' | 'unknown';

export const ROUTING_ENGINES = ['table', 'shadow', 'auto'] as const;
export type RoutingEngine = (typeof ROUTING_ENGINES)[number];
export type EffortDirection = 'up' | 'down';
export type Billing = 'plan' | 'credits' | 'unknown';
export type AutoUse = 'normal' | 'excluded' | 'recovery-only';
export interface CachePolicy {
  mode: 'explicit' | 'automatic' | 'disabled' | 'unknown';
  lifetimeMs?: number | undefined;
  lookbackRequests?: number | undefined;
}

export type CapabilityScore =
  | number
  | Partial<Record<RouterActivity | 'default', number>>;
export interface CapabilityEvidence {
  score: CapabilityScore;
  outputScale?: number | undefined;
  source: 'user' | 'local' | 'benchmark';
  date: string;
  confidence: number;
}

export interface ModelDefinition {
  cache?: CachePolicy | undefined;
  billing?: Billing | undefined;
  requiresOwnHistory?: boolean | undefined;
  autoUse?: Partial<Record<RouterMode, AutoUse>> | undefined;
  capability?: Partial<Record<ThinkingLevel, CapabilityScore>> | undefined;
  evidence?: Partial<Record<ThinkingLevel, CapabilityEvidence>> | undefined;
  model: string;
  quotaGroup?: string | undefined;
  effortCacheSharing?: EffortCacheSharing | undefined;
  contextWindow?: number | undefined;
  maxTokens?: number | undefined;
  reasoning?: boolean | undefined;
  thinkingLevels?: ThinkingLevel[] | undefined;
}

export interface RoutedTierConfig {
  activitySource?: 'builtin' | undefined;
  /** Runtime-only default-owned alternatives; never read from user JSON. */
  builtinModes?: Partial<Record<RouterMode, RoutedTierConfig>> | undefined;
  /** Validated user-owned per-mode preferences. */
  modeRoutes?: Partial<Record<RouterMode, RoutedTierConfig>> | undefined;
  model: string;
  /** False for normalization defaults; omitted on legacy in-memory profiles. */
  thinkingExplicit?: boolean | undefined;
  thinking?: ThinkingLevel | undefined;
  fallbacks?: string[] | undefined;
  /** Canonical targets and exact alias metadata, in the same order as fallbacks. */
  resolvedFallbacks?: ModelDefinition[] | undefined;
  contextWindow?: number | undefined;
  maxTokens?: number | undefined;
  reasoning?: boolean | undefined;
  thinkingLevels?: ThinkingLevel[] | undefined;
  /** Tier or alias declaration; numeric runtime defaults are not declarations. */
  resolvedContextWindow?: number | undefined;
  resolvedMaxTokens?: number | undefined;
}

export interface ClassifierContextConfig {
  previousTurns: number;
  maxHistoryTokens: number;
  toolResults: 'none' | 'last' | 'last-error' | 'recent';
  maxToolTokens: number;
  currentLoopMessages: number;
}
export interface ClassifierTextExcerpt {
  text: string;
  truncated: boolean;
}
export interface ClassifierContextState {
  currentRequest: ClassifierTextExcerpt;
  recentDialogue: (ClassifierTextExcerpt & {
    role: 'user' | 'assistant';
    scope: 'current' | 'previous' | 'notification';
  })[];
  recentToolEvidence: (ClassifierTextExcerpt & {
    isError: boolean;
    scope: 'current' | 'previous';
  })[];
}
export interface ClassifierContextMetrics {
  currentRequestTokens: number;
  historyTokens: number;
  toolTokens: number;
  historyTurns: number;
  toolResults: number;
  truncatedBlocks: number;
}

export interface AdvisorConfig {
  enabled: boolean;
  model: string;
  timeoutMs: number;
  reviewEveryRequests: number;
  confidenceThreshold: number;
  probabilityThreshold: number;
  maxStateTokens: number;
  context?: ClassifierContextConfig | undefined;
  maxRetries: number;
  temperature?: number | undefined;
}

export interface ClassifierRegistry {
  findOfType: (
    type: 'classifier',
    provider: string,
    id: string,
  ) => ClassifierModel<ClassifierApi> | undefined;
  classify: ExtensionContext['modelRegistry']['classify'];
}
export interface CapabilityCriterion {
  covers: string;
  useWhen?: readonly string[];
  notFor: readonly string[];
  examples: readonly string[];
}

export interface AdvisorProfileConfig {
  confidenceThreshold?: number | undefined;
  probabilityThreshold?: number | undefined;
  /** Explicit user-owned consent for these exact classifier references. */
  models: string[];
}

export const ROUTER_MODES = ['cost', 'balanced', 'quality'] as const;
export type RouterMode = (typeof ROUTER_MODES)[number];
export const MODE_SOURCES = [
  'session',
  'project',
  'profile',
  'default',
] as const;
export type ModeSource = (typeof MODE_SOURCES)[number];
export interface ResolvedMode {
  mode: RouterMode;
  source: ModeSource;
}
/** Which lever a mode moved for one cell; `none` keeps the configured pair. */
export const MODE_LEVERS = ['model', 'effort', 'none'] as const;
export type ModeLever = (typeof MODE_LEVERS)[number];
export interface ModeProvenance {
  readonly mode: RouterMode;
  readonly lever: ModeLever;
  /** Lever source tier, or the owning tier for a normalized built-in preference. */
  readonly sourceTier: RouterTier;
  readonly recovery?: boolean | undefined;
}

export interface RouterProfile {
  engine?: RoutingEngine | undefined;
  coldCreditCapUsd?: number | undefined;
  effortPolicy?: 'table' | undefined;
  /** Runtime-only explicit null/use-tier ownership; never accepted as a JSON field. */
  activityResets?:
    | Partial<Record<RouterActivity, readonly RouterTier[]>>
    | undefined;
  /** User-owned exact native custom-message types treated as notifications. */
  notificationTypes?: readonly string[] | undefined;
  switchPolicy?: Partial<RouterSwitchPolicy> | undefined;
  activityPreset?: 'auto' | 'off' | undefined;
  activityPresetFamily?: 'openai' | 'anthropic' | undefined;
  mode?: RouterMode | undefined;
  /** Effective, re-normalized sparse overrides; omitted tiers use the generic cell. */
  activities?:
    | Partial<
        Record<RouterActivity, Partial<Record<RouterTier, RoutedTierConfig>>>
      >
    | undefined;
  baselineTier?: RouterTier | undefined;
  advisor?: AdvisorProfileConfig | undefined;
  high?: RoutedTierConfig | undefined;
  medium?: RoutedTierConfig | undefined;
  low?: RoutedTierConfig | undefined;
  micro?: RoutedTierConfig | undefined;
}

export const STRIP_PLACEMENTS = ['below', 'above', 'status', 'hidden'] as const;
export const PANEL_LAYOUTS = ['inline', 'side', 'bottom', 'auto'] as const;
export type StripPlacement = (typeof STRIP_PLACEMENTS)[number];
export type PanelLayout = (typeof PANEL_LAYOUTS)[number];
export interface RouterLayout {
  placement: StripPlacement;
  panel: PanelLayout;
}

export type StatusLineMode = 'compact' | 'detailed';

export interface RouterSwitchPolicy {
  stability?: boolean | undefined;
  minDwellRequests?: number | undefined;
  upgradeVotes?: number | undefined;
  downgradeVotes?: number | undefined;
  downgradeMass?: number | undefined;
  returnRule?: 'off' | 'shadow' | 'apply' | undefined;
  horizonRequests: number;
  costSensitivity: number;
  strongAdviceConfidence: number;
  /** Further user turns a repeated-failure escalation holds its floor. */
  escalationHoldTurns: number;
}

export interface RouterConfig {
  activityRouting?: ActivityRouting | undefined;
  switchPolicy?: RouterSwitchPolicy | undefined;
  ui?: ({ statusLine: StatusLineMode } & Partial<RouterLayout>) | undefined;
  advisor?: AdvisorConfig | undefined;
  debug?: boolean | undefined;
  maxSessionBudget?: number | undefined;
  profiles: Record<string, RouterProfile>;
  models?: Record<string, ModelDefinition> | undefined;
  /** Built-in mode policy patches deep-merged with user edits. */
  modes?:
    | Record<RouterMode, { policy: Partial<RouterSwitchPolicy> }>
    | undefined;
  /** Top-level `mode` from the project file only. */
  projectMode?: RouterMode | undefined;
  /** Settings-tab policy edits; runtime intent that beats the mode patch. */
  sessionPolicy?: Partial<RouterSwitchPolicy> | undefined;
}

export interface RoutePair {
  tier: RouterTier;
  model: string;
  thinking: ThinkingLevel;
}

export interface RouteRecommendation extends RoutePair {
  activity?: RouterActivity | undefined;
}

export interface RouteCandidate extends RoutePair {
  id: string;
}

export interface RouteAttempt extends RoutePair {
  /** The exact declaration that admitted this attempt, including a fallback alias. */
  readonly declaredLevels?: readonly ThinkingLevel[];
}

/** A local matrix cell and its ordered, prevalidated physical attempts. Runtime only. */
export interface RoutePlan {
  readonly id: string;
  readonly tier: RouterTier;
  readonly cell: RouterActivity | undefined;
  readonly config: Readonly<RoutedTierConfig>;
  readonly attempts: readonly [
    Readonly<RouteAttempt>,
    ...Readonly<RouteAttempt>[],
  ];
  readonly mode?: ModeProvenance | undefined;
  /** Matrix plan from which a request-local effort adjustment was made. */
  readonly sourcePlanId?: string;
}
export interface ActivityCandidate {
  activity: RouterActivity;
  candidate: RouteCandidate;
}

export interface ClassifierDependencies {
  fetch?: typeof fetch;
  now?: () => number;
}

export interface ClassifierRequest {
  /** Runtime-only bounded active goal; never persisted. */
  activeGoal?: ClassifierTextExcerpt | undefined;
  askContinuity?: boolean | undefined;
  context: Context;
  /** Native-provenance notifications: progress text, not new task anchors. Runtime only. */
  notificationIndices?: readonly number[] | undefined;
  candidates: readonly RouteCandidate[];
  /** Present only when eligible activity cells change the physical attempt plan. */
  activityCandidates?: readonly ActivityCandidate[] | undefined;
  /** A single tier with several activity plans needs only the activity answer. */
  askRoute?: boolean | undefined;
  profile: AdvisorProfileConfig | undefined;
  /** Local fallback tier; abstention mass is assigned to it, never inferred remotely. */
  baselineTier: RouterTier;
  /** Absolute monotonic deadline supplied by the routing orchestrator. */
  routingDeadline: number;
  signal?: AbortSignal | undefined;
}

export const CLASSIFIER_SELECTION_BASES = ['choice', 'probability'] as const;
export type ClassifierSelectionBasis =
  (typeof CLASSIFIER_SELECTION_BASES)[number];

/** Local validation codes; remote error text is never retained. */
export const CLASSIFIER_RESPONSE_ISSUES = [
  'unreadable-body',
  'missing-answer',
  'unexpected-answer-type',
  'unknown-choice',
  'invalid-confidence',
  'distribution-keys',
  'distribution-sum',
  'distribution-argmax',
] as const;
export type ClassifierResponseIssue =
  (typeof CLASSIFIER_RESPONSE_ISSUES)[number];

export const CLASSIFIER_OUTCOMES = [
  'selected',
  'uncertain',
  'invalid-response',
  'http-error',
  'network-error',
  'deadline',
  'cancelled',
  'unavailable',
  'input-too-large',
] as const;
export type ClassifierOutcome = (typeof CLASSIFIER_OUTCOMES)[number];
export interface ClassifierDiagnostics {
  phase?: RouterPhase | 'uncertain' | undefined;
  phaseConfidence?: number | undefined;
  phaseOutcome?: 'selected' | 'uncertain' | 'invalid-response' | undefined;
  phaseResponseIssue?: ClassifierResponseIssue | undefined;
  activity?: RouterActivity | 'uncertain' | undefined;
  activityConfidence?: number | undefined;
  activityOutcome?: 'selected' | 'uncertain' | 'invalid-response' | undefined;
  activityResponseIssue?: ClassifierResponseIssue | undefined;
  context?: ClassifierContextMetrics | undefined;
  /** Locally generated per classify call, shared by reusers; never supplied remotely. */
  requestId?: string | undefined;
  outcome: ClassifierOutcome;
  latencyMs: number;
  startedAt?: number | undefined;
  model?: string | undefined;
  choice?: RouterTier | 'uncertain' | undefined;
  /** Acted-on tier, which a conservative probability selection can raise above `choice`. */
  selectedTier?: RouterTier | undefined;
  selectionBasis?: ClassifierSelectionBasis | undefined;
  confidence?: number | undefined;
  probability?: number | undefined;
  /** Cumulative probability of the selected tier and every lower tier. */
  routeProbability?: number | undefined;
  threshold?: number | undefined;
  probabilityThreshold?: number | undefined;
  timeoutMs?: number | undefined;
  candidateCount?: number | undefined;
  estimatedInputTokens?: number | undefined;
  actualInputTokens?: number | undefined;
  actualOutputTokens?: number | undefined;
  costUsd?: number | undefined;
  httpStatus?: number | undefined;
  /** HTTP calls observed through the Pi fetch hook; may include retries or several question requests. */
  attempts?: number | undefined;
  responseIssue?: ClassifierResponseIssue | undefined;
}
export interface ClassifierResult {
  /** Runtime-only validated relation; never persisted as text. */
  goalRelation?: 'continuation' | 'new-task' | undefined;
  advice?: ClassifierAdvice | undefined;
  diagnostics: ClassifierDiagnostics;
}

/** Only allowlisted local identity and numeric diagnostics cross the adapter boundary. */
export interface ClassifierAdvice {
  activity?: RouterActivity | undefined;
  candidateId: string;
  confidence: number;
  latencyMs: number;
}

export const ROUTING_REASON_CODES = [
  'baseline',
  'pinned',
  'continuation',
  'classifier',
  'fallback',
  'budget',
  'escalation',
  'cost-recovery',
  'legacy',
] as const;
export type RoutingReasonCode = (typeof ROUTING_REASON_CODES)[number];
export const isRoutingReasonCode = (
  value: unknown,
): value is RoutingReasonCode =>
  ROUTING_REASON_CODES.some((code) => code === value);
export type RoutingErrorClass = 'advisor-unavailable' | 'deadline';
export const ADVISOR_OUTCOMES = [
  'none',
  'bypassed',
  'classifier',
  'classifier-fallback',
] as const;
export type AdvisorOutcome = (typeof ADVISOR_OUTCOMES)[number];
export const isAdvisorOutcome = (value: unknown): value is AdvisorOutcome =>
  ADVISOR_OUTCOMES.some((outcome) => outcome === value);
/** Why a configured advisor was not asked on this decision. */
export const BYPASS_REASONS = [
  'pinned',
  'budget',
  'single-candidate',
  'tool-continuation',
  'no-user-turn',
  'turn-advised',
] as const;
export type BypassReason = (typeof BYPASS_REASONS)[number];
export const isBypassReason = (value: unknown): value is BypassReason =>
  BYPASS_REASONS.some((reason) => reason === value);

export const GENERATION_TRANSITIONS = [
  'initial',
  'same-model',
  'model-switch',
] as const;

/** Same measured token workload, hypothetical cache extremes; not a savings prediction. */
export interface CacheCostShadow {
  previousModel: string;
  stayAllReadUsd: number;
  stayAllNewUsd: number;
  switchAllReadUsd: number;
  switchAllNewUsd: number;
}

/** Last terminal attempt's counters; reported cost sums all observed attempts. */
export interface GenerationDiagnostics {
  /** Exact delegated model declaration, including a fallback when known. */
  billing?: Billing | undefined;
  /** Did a quota hold exclude a route or skip an attempt on this request? */
  quotaHeld?: boolean | undefined;
  /** Explicit user effort override in effect on the delegated attempt. */
  effortOverride?: boolean | undefined;
  /** A differing provider response ID is not an authorized route. */
  reportedModel?: string | undefined;
  modelMismatch?: boolean | undefined;
  /** The physical effort passed to Pi, not proof of a transmitted or served value. */
  delegatedThinking?: ThinkingLevel | undefined;
  /** SDK message field, which the host may stamp locally; not backend attestation. */
  messageThinking?: ThinkingLevel | undefined;
  costSource?: 'pi-usage-estimate' | undefined;
  /** Successful single-attempt dispatch-to-terminal wall time; not classifier latency. */
  generationDurationMs?: number | undefined;
  transition: (typeof GENERATION_TRANSITIONS)[number];
  contextTruncated: boolean;
  attempts: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reportedCostUsd?: number | undefined;
  shadow?: CacheCostShadow | undefined;
}

export const SWITCH_COST_REASONS = [
  'same-route',
  'effort-cache-shared',
  'effort-cache-unknown',
  'within-policy',
  'strong-advice',
  'cost-held',
  'cost-unknown',
] as const;
export const ADVICE_SOURCES = ['initial', 'review'] as const;
export type AdviceSource = (typeof ADVICE_SOURCES)[number];

export interface SwitchCostDiagnostic {
  reason: (typeof SWITCH_COST_REASONS)[number];
  horizonRequests: number;
  stayUsd?: number | undefined;
  switchUsd?: number | undefined;
  incrementalUsd?: number | undefined;
  /** Estimated first-request premium, separate from generation totals. */
  rebuildUsd?: number | undefined;
  steadyDeltaUsd?: number | undefined;
  confidenceOverride: boolean;
}

export const PROMPT_KEYWORDS = [
  'morethink',
  'lessthink',
  'highthink',
  'lowthink',
  'maxthink',
  'nothink',
] as const;
export type PromptKeyword = (typeof PROMPT_KEYWORDS)[number];

export const PROMPT_CONTROL_OUTCOMES = [
  'applied',
  'no-eligible-tier',
  'no-supported-effort',
  'effort-override',
  'pinned',
  'budget',
  'safeguard',
] as const;
export interface PromptControl {
  /** Absent for an ordinary first-word control. */
  source?: 'queue' | 'keyword-over-queue';
  keyword: PromptKeyword;
  outcome: (typeof PROMPT_CONTROL_OUTCOMES)[number];
}

export interface RoutingDecision {
  /** Runtime-only, omitted by the state allowlist. */
  engine?: EngineSnapshot | undefined;
  /** Retained diagnostics only; never a live selection or learning input. */
  observation?: DecisionObservation | undefined;
  /** Allowlisted diagnostic; saved decisions never authorize a prompt control. */
  promptControl?: PromptControl | undefined;
  /** Classifier terminal observation only; never an observed generation. */
  reviewOnly?: boolean | undefined;
  adviceSource?: AdviceSource | undefined;
  /** Validated semantic answer, independent of the local cell used for availability. */
  activity?: RouterActivity | undefined;
  /** Accepted ops engineering preference, runtime-only; never restored from snapshots or diagnostics. */
  activityPreference?: 'debug' | 'code' | undefined;
  /** Local cell provenance, not an inferred activity. Omitted means generic. */
  routeCell?: RouterActivity | undefined;
  profile: string;
  tier: RouterTier;
  targetProvider: string;
  targetModelId: string;
  targetLabel: string;
  reasonCode: RoutingReasonCode;
  /** Tier selected before a repeated-failure escalation raised it. */
  escalatedFrom?: RouterTier | undefined;
  mode?: RouterMode | undefined;
  modeSource?: ModeSource | undefined;
  modeLever?: ModeLever | undefined;
  /** Configured tier whose route a mode lever used. */
  modeSourceTier?: RouterTier | undefined;
  costRecovery?: boolean | undefined;
  routingLatencyMs?: number | undefined;
  errorClass?: RoutingErrorClass | undefined;
  advisor?: AdvisorOutcome | undefined;
  bypassReason?: BypassReason | undefined;
  classification?: ClassifierDiagnostics | undefined;
  generation?: GenerationDiagnostics | undefined;
  proposedRoute?: RouteRecommendation | undefined;
  switchCost?: SwitchCostDiagnostic | undefined;
  reuse?: 'same-turn' | 'shared' | 'continuation' | undefined;
  thinking: ThinkingLevel;
  timestamp: number;
  isClassifier?: boolean | undefined;
  isFallback?: boolean | undefined;
  isBudgetForced?: boolean | undefined;
  /** No successful terminal generation, including an error after visible content. */
  isGenerationFailed?: boolean | undefined;
}

export interface RouterLastProfileState {
  selectedProfile: string;
  timestamp: number;
}

export interface PersistedStateInput {
  layout?: Partial<RouterLayout> | undefined;
  routerEnabled: boolean;
  modeOverride?: RouterMode | undefined;
  selectedProfile: string | undefined;
  pinnedTierByProfile: RouterPinByProfile;
  thinkingByProfile: RouterThinkingByProfile;
  debugEnabled: boolean;
  widgetEnabled: boolean;
  debugHistory: RoutingDecision[];
  lastDecision: RoutingDecision | undefined;
  lastNonRouterModel: string | undefined;
  accumulatedCost: number;
}

export interface RouterPersistedState {
  layout?: Partial<RouterLayout> | undefined;
  ownerSessionId?: string | undefined;
  enabled: boolean;
  selectedProfile: string;
  pinTier?: RouterTier | undefined;
  pinByProfile?: RouterPinByProfile | undefined;
  thinkingByProfile?: RouterThinkingByProfile | undefined;
  /** Session-only `/router mode` override; never in the global state file. */
  modeOverride?: RouterMode | undefined;
  debugEnabled?: boolean | undefined;
  widgetEnabled?: boolean | undefined;
  debugHistory?: RoutingDecision[] | undefined;
  lastDecision?: RoutingDecision | undefined;
  lastNonRouterModel?: string | undefined;
  accumulatedCost?: number | undefined;
  timestamp: number;
}

export interface RawRouterConfig {
  activityRouting?: unknown;
  switchPolicy?: unknown;
  ui?: unknown;
  advisor?: unknown;
  debug?: unknown;
  phaseBias?: unknown;
  maxSessionBudget?: unknown;
  rules?: unknown;
  profiles?: unknown;
  models?: unknown;
  mode?: unknown;
  modes?: unknown;
}

export interface ConfigLoadResult {
  config: RouterConfig;
  warnings: string[];
}

export interface ParsedConfigFile {
  config: RawRouterConfig;
  warnings: string[];
}

export type RouterUIAdvisorId = string;
export const ROUTER_UI_VIEWS = [
  'now',
  'routes',
  'classifier',
  'usage',
  'settings',
] as const;
export type RouterUIView = (typeof ROUTER_UI_VIEWS)[number];
export type RouterUILifecycle =
  | 'choosing'
  | 'generating'
  | 'continuation'
  | 'timeout'
  | 'fallback'
  | 'budget'
  | 'cancelled'
  | 'failed'
  | 'off'
  | 'idle';

/** Flat fields make compare-and-set undo independent of unrelated edits. */
export interface RouterUIControls {
  mode?: RouterMode | undefined;
  pin: RouterPin;
  baseline: RouterPin;
  budget: number | undefined;
  advisor: RouterUIAdvisorId | undefined;
  timeout: number;
  reviewEveryRequests: number;
  costHorizon: number;
  costSensitivity: number;
  strongAdviceConfidence: number;
  thinkingHigh: ThinkingLevel | undefined;
  thinkingMedium: ThinkingLevel | undefined;
  thinkingLow: ThinkingLevel | undefined;
  thinkingMicro: ThinkingLevel | undefined;
}
export type RouterUIControlChange = {
  [K in keyof RouterUIControls]-?: {
    key: K;
    before: RouterUIControls[K];
    after: RouterUIControls[K];
  };
}[keyof RouterUIControls];
export interface RouterUIControlTransaction {
  profile: string;
  action: 'apply' | 'undo';
  changes: readonly RouterUIControlChange[];
}
export interface RouterUIRoute {
  /** Only the live, registered response ID. Retained decisions preserve mismatch alone. */
  reportedModel?: string | undefined;
  modelMismatch?: boolean | undefined;
  activity?: RouterActivity | undefined;
  routeCell?: RouterActivity | undefined;
  tier: RouterTier;
  provider: string;
  model: string;
  thinking: ThinkingLevel;
}
/** Effective configured override, not advice or an observed generation. */
export type RouterUIActivityCell = {
  source?: 'builtin' | undefined;
  activity: RouterActivity;
  configured: Readonly<RoutePair>;
  fallbacks: readonly string[];
} & (
  | {
      availability: 'eligible';
      /** First currently text-capable attempt; request input/context/auth are not checked here. */
      eligible: RouterUIRoute;
    }
  | {
      availability: 'unavailable' | 'unknown' | 'disabled';
      eligible?: undefined;
    }
);
export interface RouterUIChatModel {
  /** Canonical physical chat target; logical router models are excluded. */
  model: string;
  name: string;
  efforts: readonly ThinkingLevel[];
}
export interface RouterUIRouteCellState {
  state: 'inherited' | 'builtin' | 'override' | 'missing';
  /** Opaque CAS token for normalized capability metadata; never rendered. */
  revision?: string | undefined;
  model?: string | undefined;
  thinking?: ThinkingLevel | undefined;
  fallbacks: readonly string[];
}
export interface RouterUIRouteMetadata {
  billing: Billing;
  cache: CachePolicy['mode'];
  sharing: EffortCacheSharing;
  autoUse: AutoUse;
  ownHistory: boolean;
  rating: CapabilityRating | undefined;
}
export type RouterUIRoutePreference = {
  mode: ResolvedMode;
} & (
  | {
      status: 'eligible';
      route: Readonly<RoutePair>;
      metadata?: RouterUIRouteMetadata | undefined;
      lever: ModeLever;
      sourceTier: RouterTier;
      bypass?: 'pin' | 'effort' | 'activity-off' | undefined;
      fallback?: boolean | undefined;
    }
  | {
      status: 'unknown' | 'unavailable';
      route?: undefined;
    }
);

export interface RouterUIRouteCell {
  activity: RouterActivity;
  tier: RouterTier;
  /** Current effective profile configuration, before queued UI changes. */
  current: RouterUIRouteCellState;
  /** Normal text-only preference, before transient switch/recovery holds. */
  preferred?: RouterUIRoutePreference | undefined;
  pendingPreferred?: RouterUIRoutePreference | undefined;
  /** Next-user-boundary route value, when a transaction is already queued. */
  pending?: RouterUIRouteCellState | undefined;
  /** Configured generic route used by reset-to-generic. */
  generic: RouterUIRouteCellState;
  /** Effective mapped effort under the active all-activity tier override. */
  effectiveThinking?: ThinkingLevel | undefined;
  /** Effective effort after any queued control changes are activated. */
  pendingEffectiveThinking?: ThinkingLevel | undefined;
  /** Tier-wide session override, if one currently applies to this cell. */
  tierEffortOverride?: ThinkingLevel | undefined;
  /** Tier-wide override that will apply after queued controls activate. */
  pendingTierEffortOverride?: ThinkingLevel | undefined;
}
export interface RouterUIRouteSelection {
  model: string;
  thinking: ThinkingLevel;
  /** Ordered target fallback chain retained by the editor. */
  fallbacks?: readonly string[] | undefined;
}
export interface RouterUIRouteCellChange {
  activity: RouterActivity;
  tier: RouterTier;
  before: RouterUIRouteCellState;
  /** Undefined removes the sparse cell override and restores generic inheritance. */
  after: RouterUIRouteSelection | undefined;
}
export interface RouterUIRouteTransaction {
  profile: string;
  changes: readonly RouterUIRouteCellChange[];
}
export interface RouterUIAdviceObservation {
  goal?: RouterActivity | 'uncertain' | undefined;
  phase?: RouterPhase | 'uncertain' | undefined;
  phaseOutcome?: ClassifierDiagnostics['phaseOutcome'];
  profile?: string | undefined;
  source?: AdviceSource | undefined;
  advisor: RouterUIAdvisorId;
  requestId?: string | undefined;
  outcome: ClassifierOutcome;
  latencyMs?: number | undefined;
  httpAttempts?: number | undefined;
  costUsd?: number | undefined;
}
export interface RouterUIHistoryEntry {
  /** A different profile generated between these two profile-filtered rows. */
  afterGap?: boolean;
  failed?: boolean | undefined;
  reason?: RoutingReasonCode | undefined;
  reviewOnly?: boolean | undefined;
  actual?: RouterUIRoute | undefined;
  proposed?: RouterUIRoute | undefined;
  switchCost?: SwitchCostDiagnostic | undefined;
  advice?: RouterUIAdviceObservation | undefined;
  reuse?: RoutingDecision['reuse'];
  /** Cost for this observation only; reuses must not repeat an earlier cost. */
  generationCostUsd?: number | undefined;
  generationAttempts?: number | undefined;
  delegatedThinking?: ThinkingLevel | undefined;
  messageThinking?: ThinkingLevel | undefined;
  costSource?: GenerationDiagnostics['costSource'];
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
}
export const ROUTER_UI_POLICY_CONTROLS = {
  costHorizon: 'horizonRequests',
  costSensitivity: 'costSensitivity',
  strongAdviceConfidence: 'strongAdviceConfidence',
} as const satisfies Partial<
  Record<keyof RouterUIControls, keyof RouterSwitchPolicy>
>;
export type RouterUIPolicyControl = keyof typeof ROUTER_UI_POLICY_CONTROLS;
export type RouterUIPolicySource = 'config' | 'profile' | 'mode' | 'session';
/** A pin bypasses the whole mode; an effort override, only the listed tiers. */
export type RouterModeBypass = 'pin' | readonly RouterTier[];
/** Presentation only: no credentials, transcript text or remote explanations. */
export interface RouterUISnapshot {
  runtime?: RouterRuntimeView | undefined;
  profile: string;
  lifecycle: RouterUILifecycle;
  promptControl?: PromptControl | undefined;
  /** Recorded catalog costs only, not a complete billing ledger. */
  accumulatedCost?: number | undefined;
  classifiers: readonly { model: string; name: string; textInput: boolean }[];
  /** Physical chat targets only; excludes logical router recursion and auth data. */
  chatModels: readonly RouterUIChatModel[];
  reuse?: RoutingDecision['reuse'];
  bypassReason?: BypassReason | undefined;
  reason?: RoutingReasonCode | undefined;
  costRecovery?: boolean | undefined;
  failure?: 'request-failed' | undefined;
  actual?: RouterUIRoute | undefined;
  advised?: RouterUIRoute | undefined;
  switchCost?: SwitchCostDiagnostic | undefined;
  advice?: RouterUIAdviceObservation | undefined;
  lastAdvice?: RouterUIAdviceObservation | undefined;
  loggingEnabled: boolean;
  mode: ResolvedMode;
  modeBypass?: RouterModeBypass | undefined;
  policy?: Readonly<RouterSwitchPolicy> | undefined;
  coldCreditCapUsd?: number | undefined;
  /** Where each shown switch-policy control value comes from. */
  policySources: Readonly<Record<RouterUIPolicyControl, RouterUIPolicySource>>;
  controls: Readonly<RouterUIControls>;
  pendingControls?: Readonly<RouterUIControls> | undefined;
  pendingRoutes?: boolean | undefined;
  eligible: Readonly<Partial<Record<RouterTier, RouterUIRoute>>>;
  activityRouting: ActivityRouting;
  genericRoutes?:
    | readonly {
        tier: RouterTier;
        configured: RouterUIRouteCellState;
        preferred: RouterUIRoutePreference;
      }[]
    | undefined;
  activityCells: readonly RouterUIActivityCell[];
  activityPreset?: string | undefined;
  routeCells: readonly RouterUIRouteCell[];
  privacy: {
    advisorEnabled: boolean;
    context?: Readonly<ClassifierContextConfig> | undefined;
    approvedModels: readonly string[];
    /** Public host capability only; not backend-login attestation. */
    auth: 'available' | 'unavailable' | 'unknown';
  };
  /** Active-branch retained decisions, not a session ledger; UI caps at 50.
   * Replace the array when observations change; keep its identity on token refreshes. */
  history: readonly RouterUIHistoryEntry[];
  /**
   * Catalog estimate: the retained replies' token counters priced on the model
   * selected before the router. Absent without that model, a price, or tokens.
   */
  comparison?: RouterUIComparison | undefined;
}
export interface RouterUIComparison {
  /** Model id the user selected before the router. */
  model: string;
  yourUsd: number;
  routedUsd: number;
  /** Matched single-attempt replies priced on both sides. */
  replies: number;
}
export type RouterUIDiagnostic =
  | 'decisions'
  | 'candidates'
  | 'cache'
  | 'evidence';
export interface RouterUIAdapters {
  layout?: {
    get: () => RouterLayout;
    set: (change: Partial<RouterLayout> | 'reset') => void;
  };
  diagnostics?: (topic: RouterUIDiagnostic) => readonly string[];
  /** Bound to the owner, branch lifecycle and profile that opened this view. */
  runtimeActions?: RouterRuntimeActions | undefined;
  getSnapshot: () => RouterUISnapshot;
  /** Atomically compare all before values; reject conflicts; queue next-user-turn controls. */
  applyControls: (
    transaction: RouterUIControlTransaction,
  ) => Promise<'applied' | 'conflict'>;
  /** Compare-and-set sparse per-cell route edits; changes stay pending until a user boundary. */
  applyRoutes: (
    transaction: RouterUIRouteTransaction,
  ) => Promise<'applied' | 'conflict' | 'invalid'>;
  subscribe: (refresh: () => void) => () => void;
  /** Abort on session replacement/reload/shutdown to complete and dispose the inspector. */
  signal?: AbortSignal | undefined;
}

export type StripControl = 'mode' | 'pin' | 'effort';
export interface RouterUIPreferences {
  drawer?: { active?: StripControl | undefined };
  placement?: StripPlacement;
  adapters?: RouterUIAdapters;
  openQuick?: () => void;
  widgetEnabled: boolean;
  statusLine?: StatusLineMode | undefined;
}

/** Runtime-only observations. They must never affect generation or enter snapshots. */
export interface RouterRequestObservation {
  stage: 'selected' | 'generating' | 'complete' | 'cancelled' | 'failed';
  decision?: RoutingDecision | undefined;
}
export interface RouterUIPendingControls {
  base: RouterUIControls;
  value: RouterUIControls;
  /** Policy layers at queue time; policy edits conflict only when these change, not the mode. */
  policyLayers: string;
}
/** Runtime only; the deadline can be infinite for an unresolved billing block. */
export interface RouterHold {
  /** Untagged scopes are not trusted model identities for display. */
  scopeType?: 'model' | 'shared';
  scope: string;
  kind: 'capacity' | 'quota' | 'billing';
  until: number;
  resetKnown: boolean;
  streak: number;
}

export interface RouterRuntimeObservations {
  readonly activeHolds: readonly RouterHold[];
  readonly decisionStats: DecisionStats;
  readonly replaySize: number;
}

export interface RouterRuntimeView extends RouterRuntimeObservations {
  readonly engine: RoutingEngine;
  readonly engineSource: 'session' | 'profile' | 'default';
  readonly queuedEffort: EffortDirection | undefined;
  readonly lastEngine: EngineSnapshot | undefined;
}

export interface RouterRuntimeActions {
  /** False means the view is stale or the action is unavailable. */
  setEngine: (engine: RoutingEngine | undefined) => boolean;
  setEffort: (action: EffortDirection | 'cancel') => boolean;
  resetCache: () => boolean;
  /** Explicit user action only. Throws a value-free error on failure. */
  exportReplay: (path: string) => number;
}

export interface RouterUIRuntimeState
  extends Partial<RouterRuntimeObservations> {
  engineOverride?: RoutingEngine | undefined;
  readonly queuedEffort?: EffortDirection | undefined;
  readonly resetProviderLearning?: (() => void) | undefined;
  currentConfig: RouterConfig;
  readonly accumulatedCost?: number | undefined;
  readonly selectedProfile: string | undefined;
  readonly routerEnabled: boolean;
  readonly pinnedTierByProfile: RouterPinByProfile;
  readonly thinkingByProfile: RouterThinkingByProfile;
  modeOverride?: RouterMode | undefined;
  readonly lastDecision: RoutingDecision | undefined;
  readonly debugHistory: readonly RoutingDecision[];
  readonly debugEnabled?: boolean;
  /** `provider/model` selected before the router, for the same-tokens estimate. */
  readonly lastNonRouterModel?: string | undefined;
  readonly currentModelRegistry:
    | Pick<ExtensionContext['modelRegistry'], 'find' | 'getModelsOfType'>
    | undefined;
}
