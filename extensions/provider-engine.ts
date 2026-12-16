import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import { type EngineInput, selectEngineRoute } from './engine/selection';
import type { EngineSnapshot } from './engine/snapshot';
import { effectivePolicy } from './modes';
import type { RequestEconomics } from './provider-economics';
import { type LearningTicket, opaqueId } from './provider-learning';
import type { RouteMatrix } from './routing';
import type {
  RoutePair,
  RoutePlan,
  RouterConfig,
  RouterMode,
  RouterProfile,
  RoutingDecision,
  RoutingEngine,
} from './types';

export interface SelectedRoute {
  decision: RoutingDecision;
  plan: RoutePlan;
  /** Set only by a new, accepted operation with a matching prior goal. */
  continuedGoal?: boolean;
}

interface Selection {
  engine: RoutingEngine;
  mode: RouterMode;
  config: RouterConfig;
  profile: RouterProfile;
  matrix: RouteMatrix;
  table: SelectedRoute;
  advised: SelectedRoute;
  bypass: EngineInput['bypass'];
  continuing: boolean;
  progressAllowed: boolean;
  economics: RequestEconomics;
  ticket: LearningTicket;
  decisionFor: (plan: RoutePlan) => RoutingDecision;
}

const pairFor = ({ plan, decision }: SelectedRoute) =>
  plan.attempts.find(
    (pair) =>
      pair.model === decision.targetLabel &&
      pair.thinking === decision.thinking,
  );
const plainPair = ({ tier, model, thinking }: RoutePair): RoutePair => ({
  tier,
  model,
  thinking,
});

/** Only validated cells can be returned; candidate IDs are not generation authority. */
export const bindEngine = (selection: Selection) => {
  const {
    engine,
    mode,
    config,
    profile,
    matrix,
    table,
    advised,
    bypass,
    economics,
    ticket,
  } = selection;
  const incumbent = selection.continuing ? ticket.incumbent : undefined;
  const diagnostics = advised.decision.classification;
  const activity = advised.decision.activity;
  const tier = advised.plan.tier;
  const advice =
    !bypass && diagnostics
      ? {
          sequence: ticket.sequence,
          tier,
          activity,
          topChoiceConfidence:
            diagnostics.selectionBasis === 'choice' &&
            diagnostics.choice === tier &&
            diagnostics.selectedTier === tier
              ? diagnostics.confidence
              : undefined,
          routeProbability:
            diagnostics.selectedTier === tier
              ? diagnostics.routeProbability
              : undefined,
          semanticProgress:
            selection.progressAllowed &&
            diagnostics.activityOutcome === 'selected' &&
            diagnostics.phaseOutcome === 'selected' &&
            (diagnostics.phase === 'verify' ||
              diagnostics.phase === 'execute' ||
              diagnostics.phase === 'report'),
        }
      : undefined;
  const tablePair = pairFor(table);
  if (!tablePair) throw new Error('Missing validated generation attempt.');
  // A keyed effort step or mandatory signed continuation can replace its own cell only.
  const plans = [...matrix.plans];
  const index = plans.findIndex(
    (plan) => plan.tier === table.plan.tier && plan.cell === table.plan.cell,
  );
  if (index >= 0) plans[index] = table.plan;
  else if (bypass === 'native') plans.push(table.plan);
  else throw new Error('No current route for the selected cell.');
  const comparable =
    incumbent &&
    plans.some(
      (plan) =>
        plan.tier === incumbent.pair.tier &&
        plan.cell === incumbent.cell &&
        plan.attempts.some(
          (pair) =>
            pair.model === incumbent.pair.model &&
            pair.thinking === incumbent.pair.thinking,
        ),
    );
  const routes: EngineSnapshot['routes'][number][] = [];
  const candidates = plans.map((plan) => {
    const pair = plan === table.plan ? tablePair : plan.attempts[0];
    const primaryId = opaqueId([pair.model, pair.thinking]);
    const id = opaqueId([plan.tier, plan.cell, primaryId]);
    const quote = economics.quote(pair, mode, activity ?? plan.cell, {
      compare: comparable,
    });
    routes.push({
      id,
      pair: plainPair(pair),
      rating: quote?.rating,
      price: quote?.price,
      comparison: quote?.comparison,
      cache: quote?.proposed.reuse,
    });
    return { id, primaryId, tier: plan.tier, cell: plan.cell, ...quote?.facts };
  });
  const current =
    incumbent &&
    candidates.find(
      (candidate) =>
        candidate.tier === incumbent.pair.tier &&
        candidate.cell === incumbent.cell &&
        candidate.primaryId ===
          opaqueId([incumbent.pair.model, incumbent.pair.thinking]),
    );
  const input: EngineInput = {
    engine,
    mode,
    policy: effectivePolicy(config, mode, profile),
    candidates,
    tableId: candidates[plans.indexOf(table.plan)]?.id ?? '',
    incumbentId: current?.id,
    continuing: !!current,
    scope: current && incumbent ? incumbent.scope : String(ticket.sequence),
    dwellRequests: current && incumbent ? incumbent.dwell : 0,
    votes: current ? structuredClone(incumbent?.votes) : undefined,
    advice,
    bypass,
    coldCreditCapUsd: profile.coldCreditCapUsd,
  };
  const result = selectEngineRoute(input);
  const planFor = (id?: string) =>
    plans[candidates.findIndex((candidate) => candidate.id === id)];
  const plan = planFor(result.servedId);
  if (!plan) throw new Error(`No eligible engine route: ${result.reason}.`);
  const proposed = planFor(result.proposedId);
  const decision =
    plan === table.plan
      ? { ...table.decision }
      : {
          ...advised.decision,
          mode: undefined,
          modeSource: undefined,
          modeLever: undefined,
          modeSourceTier: undefined,
          ...selection.decisionFor(plan),
        };
  if (proposed && proposed !== plan)
    decision.proposedRoute = { ...plainPair(proposed.attempts[0]), activity };
  const snapshot: EngineSnapshot = { input, result, routes };
  decision.engine = snapshot;
  const selectedPair = plan === table.plan ? tablePair : plan.attempts[0];
  const votes = structuredClone(result.votes);
  const { scope, continuing } = input;
  const complete = (model: Model<Api>, message: AssistantMessage) => {
    const pair = pairFor({ plan, decision });
    if (!pair || !decision.generation) return void ticket.complete();
    const loss = ticket.complete({
      target: economics.targetFor(pair, model),
      generation: decision.generation,
      message,
      nowMs: economics.now(),
      scope,
      continuing,
      cell: plan.cell,
      pair: plainPair(pair),
      votes: pair === selectedPair ? votes : undefined,
    });
    if (loss) snapshot.loss = loss;
  };
  return { plan, decision, complete };
};
