import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import { selectedAdviceConfidence } from './choice';
import { type EngineInput, selectEngineRoute } from './engine/selection';
import type { EngineSnapshot } from './engine/snapshot';
import { effectivePolicy } from './modes';
import type { RequestEconomics } from './provider-economics';
import { type LearningTicket, opaqueId } from './provider-learning';
import { activityForPlan, planForActivity, type RouteMatrix } from './routing';
import { switchCostAllowance } from './switch-policy';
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
  unmarkedIntercom?: boolean;
  progressAllowed: boolean;
  economics: RequestEconomics;
  ticket: LearningTicket;
  decisionFor: (plan: RoutePlan, pair: RoutePair) => RoutingDecision;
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
  const intercom =
    selection.unmarkedIntercom && (!bypass || bypass === 'no-advice')
      ? ticket.incumbent
      : undefined;
  const reference = incumbent ?? intercom;
  const policy = effectivePolicy(config, mode, profile);
  const diagnostics = advised.decision.classification;
  const activity = advised.decision.activity;
  const tier = advised.plan.tier;
  const phase =
    selection.progressAllowed &&
    diagnostics?.activityOutcome === 'selected' &&
    diagnostics.phaseOutcome === 'selected'
      ? diagnostics.phase
      : undefined;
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
            phase === 'verify' || phase === 'execute' || phase === 'report',
          shortWork: phase === 'verify' || phase === 'report' || undefined,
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
  const source =
    reference &&
    plans.find(
      (plan) =>
        plan.tier === reference.pair.tier && plan.cell === reference.cell,
    );
  const actual =
    reference &&
    source?.attempts.find(
      (pair) =>
        pair.model === reference.pair.model &&
        pair.thinking === reference.pair.thinking,
    );
  const preference = advice && advised.decision.activityPreference;
  const bind = (plan: RoutePlan, pair: RoutePair) => {
    const primaryId = opaqueId([pair.model, pair.thinking]);
    const id = opaqueId([plan.tier, plan.cell, primaryId]);
    const activity = activityForPlan(advised.decision, plan);
    const activityEligible =
      preference &&
      planForActivity(profile, matrix, plan.tier, preference, true)?.id ===
        plan.id;
    const quote = economics.quote(pair, mode, activity ?? plan.cell, {
      compare: !!actual && !!incumbent,
      shortWork: advice?.shortWork,
      intercom: !!actual && !!intercom,
    });
    const route = {
      id,
      pair: plainPair(pair),
      rating: quote?.rating,
      price: quote?.price,
      comparison: quote?.comparison,
      cache: quote?.proposed.reuse,
    };
    const candidate = {
      id,
      primaryId,
      tier: plan.tier,
      cell: plan.cell,
      activityEligible,
      ...quote?.facts,
      intercomConfidence:
        intercom && advice && diagnostics
          ? selectedAdviceConfidence(diagnostics, {
              tier: pair.tier !== intercom.pair.tier,
              activity: plan.cell !== intercom.cell,
            })
          : undefined,
    };
    return { plan, pair, activity, candidate, route };
  };
  // A Table continuation can still target a fallback after learning was
  // fenced. Only the cell primary competes; neither stay creates a new plan.
  const tableRoute = bind(table.plan, tablePair);
  const retainedFallback =
    source && actual && actual !== source.attempts[0]
      ? bind(source, actual)
      : undefined;
  const fallback =
    tablePair !== table.plan.attempts[0]
      ? tableRoute
      : incumbent ||
          (retainedFallback?.candidate.warm &&
            retainedFallback.candidate.intercomInputUsd !== undefined)
        ? retainedFallback
        : undefined;
  const cells = plans.map((plan) =>
    plan === table.plan && tablePair === plan.attempts[0]
      ? tableRoute
      : bind(plan, plan.attempts[0]),
  );
  const bindings = fallback ? [...cells, fallback] : cells;
  const current = actual && bindings.find((entry) => entry.pair === actual);
  const priced = current?.candidate.intercomInputUsd;
  const intercomCache =
    intercom && current?.candidate.warm && priced !== undefined
      ? {
          referenceId: current.candidate.id,
          limitUsd: priced * switchCostAllowance(policy.costSensitivity),
        }
      : undefined;
  const input: EngineInput = {
    engine,
    mode,
    policy,
    intercomCache,
    candidates: cells.map((entry) => entry.candidate),
    fallbackIncumbent: fallback?.candidate,
    tableId: tableRoute.candidate.id,
    incumbentId: incumbent ? current?.candidate.id : undefined,
    continuing: !!current && !!incumbent,
    scope: current && incumbent ? incumbent.scope : String(ticket.sequence),
    dwellRequests: current && incumbent ? incumbent.dwell : 0,
    votes: current && incumbent ? structuredClone(incumbent.votes) : undefined,
    advice,
    bypass,
    coldCreditCapUsd: profile.coldCreditCapUsd,
  };
  const result = selectEngineRoute(input);
  const served = bindings.find(
    (entry) => entry.candidate.id === result.servedId,
  );
  if (!served) throw new Error(`No eligible engine route: ${result.reason}.`);
  const { plan, pair: selectedPair } = served;
  const proposed = bindings.find(
    (entry) => entry.candidate.id === result.proposedId,
  );
  const decision =
    served === tableRoute
      ? { ...table.decision }
      : {
          ...advised.decision,
          mode: undefined,
          modeSource: undefined,
          modeLever: undefined,
          modeSourceTier: undefined,
          activity: served.activity,
          ...selection.decisionFor(plan, selectedPair),
        };
  if (proposed && proposed !== served)
    decision.proposedRoute = {
      ...plainPair(proposed.pair),
      activity: proposed.activity,
    };
  const snapshot: EngineSnapshot = {
    input,
    result,
    routes: bindings.map((entry) => entry.route),
  };
  decision.engine = snapshot;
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
