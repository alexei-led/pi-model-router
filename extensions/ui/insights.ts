import { movementDefaults } from '../engine/movement';
import type { EngineChoice } from '../engine/selection';
import type { DecisionStats } from '../observability/stats';
import type { RouterRuntimeView, RouterUISnapshot } from '../types';
import {
  cacheLines,
  costTotal,
  diagnosticLines,
  engineLine,
  switchComparison,
} from './diagnostics';
import { count, latency, percent, usdFine } from './format';

const held = (choice: EngineChoice) =>
  choice.servedId && choice.proposedId !== choice.servedId;

/** IDs stay local. The post-gate selection is not necessarily the final attempt. */
export const movementLines = (view: RouterRuntimeView): string[] => {
  const engine = view.lastEngine;
  if (!engine) return [];
  const { input, result, routes } = engine;
  const target = (id?: string) => routes.find((route) => route.id === id);
  const label = (id?: string) => {
    const pair = target(id)?.pair;
    return pair
      ? `${pair.tier} · ${pair.model} · ${pair.thinking}`
      : 'unavailable';
  };
  const choiceLines = (choice: EngineChoice, shadow: boolean) => {
    const prefix = shadow
      ? 'Shadow Auto'
      : `Last ${result.engine} · ${input.mode}`;
    const reason =
      choice.reason === 'bypass'
        ? (input.bypass ?? choice.reason)
        : choice.reason;
    const ballot =
      shadow || result.engine === 'auto'
        ? result.votes?.auto
        : result.votes?.table;
    const votes =
      ballot && held(choice)
        ? ` · ${ballot.direction} ${count(ballot.count, 'vote')}`
        : '';
    const lines = [
      `${prefix} · ${held(choice) ? 'held: ' : ''}${reason}${votes}`,
      `Target: ${label(choice.proposedId)}`,
      `${shadow ? 'Would select' : 'Selected'} after gates: ${label(choice.servedId)}`,
    ];
    const comparison = target(choice.proposedId)?.comparison;
    if (input.incumbentId && choice.proposedId !== input.incumbentId) {
      lines.push(
        comparison
          ? switchComparison(comparison, input.policy?.returnRule)
          : 'Switch estimate and payback unknown',
      );
    }
    return lines;
  };
  return [
    ...choiceLines(result, false),
    ...(input.continuing
      ? [
          `Dwell: ${count(input.dwellRequests, 'successful request')} before selection`,
        ]
      : []),
    ...(result.shadow ? choiceLines(result.shadow, true) : []),
  ];
};

const reversalLine = ({ cheaper }: DecisionStats) =>
  `Cheaper catalog switches: ${cheaper.cheaper}/${cheaper.pricedSwitches} priced · comparable next steps n=${cheaper.followed} · ${cheaper.reversed} reversed (${cheaper.manualReturns} manual) · ${cheaper.escalated} escalated`;

export const reliabilityLines = (stats: DecisionStats): string[] => {
  const c = stats.classifier;
  return [
    'Retained branch · all profiles and classifiers, not accuracy',
    `Unique operations ${c.operations} · non-cancelled n=${c.nonCancelled} · ${c.withoutId} without IDs excluded`,
    `Selected ${c.selected} · abstained ${c.uncertain} · timed out ${c.timeouts} · other failures ${c.nonCancelled - c.selected - c.uncertain - c.timeouts}`,
    `Latency n=${c.latencySamples} · p50 ${c.p50Ms === undefined ? 'unknown' : latency(c.p50Ms)} · p95 ${c.p95Ms === undefined ? 'unknown' : latency(c.p95Ms)}`,
    `Advice cost: ${costTotal(c.cost)}`,
    reversalLine(stats),
  ];
};

export const branchUsageLines = (stats: DecisionStats): string[] => {
  const { generation, switches, quota, overrides, shadow } = stats;
  return [
    '',
    `All profiles · ${count(stats.decisions, 'decision')} · ${count(stats.reviews, 'review')}`,
    `Pi estimates by declared billing · ${costTotal(generation.cost)}`,
    ...generation.byBilling.map((row) => `${row.key}: ${costTotal(row)}`),
    `${generation.failed} failed · ${generation.mismatches} mismatches · ${generation.multipleAttempts} multi-attempt`,
    ...cacheLines(stats.cache),
    `Moves held ${switches.held} · quota held ${quota.held}/${quota.observed} observed`,
    `Manual ${overrides.manual} · pins ${overrides.pinned} · controls ${overrides.prompt} · effort overrides ${overrides.effort}/${overrides.effortObserved} observed`,
    reversalLine(stats),
    `Shadow vs Table after gates · n=${shadow.compared} of ${shadow.decisions} · ${shadow.agreed} agreed · ${shadow.held} held`,
    `${shadow.bypassed} bypassed · ${shadow.unrated} unrated · ${shadow.unavailable} unavailable`,
    'Observations, not savings or a bill. Profile totals overlap.',
  ];
};

export const settingsLines = (snapshot: RouterUISnapshot): string[] => {
  const { runtime, policy, mode, controls, policySources } = snapshot;
  if (!runtime) return [];
  const defaults = movementDefaults[mode.mode];
  const gates =
    policy?.stability === undefined
      ? runtime.engine === 'shadow'
        ? 'Auto comparison only'
        : runtime.engine === 'auto'
          ? 'on'
          : 'off'
      : policy.stability
        ? 'on'
        : 'off';
  return [
    engineLine(runtime),
    'Engine changes reset local learning and replay now. Inherit clears the session choice.',
    `Active policy · horizon ${controls.costHorizon} (${policySources.costHorizon}) · sensitivity ${percent(controls.costSensitivity)} (${policySources.costSensitivity}) · strong advice ${percent(controls.strongAdviceConfidence)} (${policySources.strongAdviceConfidence})`,
    `Stability ${gates} · up/down votes ${policy?.upgradeVotes ?? defaults.up}/${policy?.downgradeVotes ?? defaults.down} · down mass ${percent(policy?.downgradeMass ?? defaults.mass)} · minimum dwell ${policy?.minDwellRequests ?? defaults.dwell} requests`,
    `Return risk ${policy?.returnRule ?? 'shadow'} · cold credits cap ${snapshot.coldCreditCapUsd === undefined ? 'unset' : usdFine(snapshot.coldCreditCapUsd)} (not a spending limit)`,
    ...diagnosticLines('holds', runtime, []),
    `Reset learning clears local estimates, reviews and ${count(runtime.replaySize, 'replay capture')}. Provider caches, history and holds stay.`,
  ];
};
