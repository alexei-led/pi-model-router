import type {
  Api,
  AssistantMessage,
  CacheRetention,
  Context,
  Model,
} from '@earendil-works/pi-ai';
import { responseModelDiffers } from './context';
import { parseCanonicalModelRef } from './domain';
import {
  type PriceCandidate,
  priceHorizon,
  priceInputAtReads,
  priceShortSwitchDelta,
  priceSwitch,
} from './economics/horizon';
import { autoRestriction } from './engine/candidates';
import { relativeOutputScale, resolveCapability } from './evidence/capability';
import { modelMetadata, permitsOpaqueHistory } from './model-metadata';
import { effectivePolicy } from './modes';
import type { ProviderHolds } from './provider-failover';
import { type LearningTicket, opaqueId } from './provider-learning';
import type {
  ModelDefinition,
  RoutePair,
  RouterActivity,
  RouterConfig,
  RouterMode,
  RouterProfile,
  RoutingEngine,
} from './types';

interface RequestFacts {
  config: RouterConfig;
  profile: RouterProfile;
  context: Context;
  contextTokens: number;
  engine: RoutingEngine;
  retention?: CacheRetention | undefined;
  holds?: ProviderHolds | undefined;
  find: (provider: string, id: string) => Model<Api> | undefined;
  ticket: LearningTicket;
}

// Before any output, the router can only report a failure under the logical profile.
const isRouterFailureStub = (message: AssistantMessage) =>
  message.provider === 'router' &&
  (message.stopReason === 'error' || message.stopReason === 'aborted') &&
  message.content.length === 0 &&
  message.responseModel === undefined &&
  message.responseId === undefined &&
  message.usage.totalTokens === 0 &&
  message.usage.output === 0;

/** All assistant history matters, not just the last message. Never authorize a reported substitution. */
const historyBoundary = (config: RouterConfig, context: Context) => {
  const models = new Set<string>();
  let isolated = false;
  for (const message of context.messages) {
    if (message.role !== 'assistant' || isRouterFailureStub(message)) continue;
    const ref = `${message.provider}/${message.model}`;
    models.add(ref);
    if (responseModelDiffers(message))
      models.add(`${message.provider}/${message.responseModel}`);
  }
  for (const ref of models)
    if (modelMetadata(config, ref)?.requiresOwnHistory) isolated = true;
  return (ref: string) =>
    !models.size ||
    (models.size === 1 && models.has(ref)) ||
    (!isolated && !modelMetadata(config, ref)?.requiresOwnHistory);
};

/** Registry, metadata and clock adapter. No Model or raw metadata enters an engine snapshot. */
export const createRequestEconomics = (input: RequestFacts) => {
  const { config, profile, contextTokens, engine, retention, holds, ticket } =
    input;
  const now = holds?.now ?? Date.now;
  const historyAllows = historyBoundary(config, input.context);
  const previous = input.context.messages.findLast(
    (entry) => entry.role === 'assistant',
  );
  const outputTokens =
    ticket.incumbent?.outputTokens ??
    (previous &&
    !responseModelDiffers(previous) &&
    previous.stopReason !== 'error' &&
    previous.stopReason !== 'aborted'
      ? previous.usage.output
      : 0);
  const find = (provider: string, id: string) => {
    const model = input.find(provider, id);
    return model?.provider === provider && model.id === id ? model : undefined;
  };
  const findPair = (pair: RoutePair) => {
    const { provider, modelId } = parseCanonicalModelRef(pair.model);
    return find(provider, modelId);
  };
  // Pi resolves a virtual entry only after dispatch. Project the strictest
  // applicable Auto rule onto the opaque entry, including for Shadow/replay.
  const autoUseFor = (
    model: Model<Api>,
    mode: RouterMode,
    declared: ModelDefinition['autoUse'],
  ): ModelDefinition['autoUse'] => {
    if (model.api !== 'pi-virtual') return declared;
    const definitions = Object.values(config.models ?? {});
    if (
      definitions.some(
        (entry) =>
          entry.autoUse?.[mode] === 'excluded' ||
          (profile.coldCreditCapUsd !== undefined &&
            entry.billing === 'credits'),
      )
    )
      return { ...declared, [mode]: 'excluded' };
    if (definitions.some((entry) => entry.autoUse?.[mode] === 'recovery-only'))
      return { ...declared, [mode]: 'recovery-only' };
    return declared;
  };
  const ratingFor = (pair: RoutePair, activity: RouterActivity | undefined) =>
    resolveCapability({
      model: pair.model,
      thinking: pair.thinking,
      activity,
      metadata: modelMetadata(config, pair.model),
      nowMs: now(),
    });
  const targetFor = (pair: RoutePair, model: Model<Api>) => {
    const metadata = modelMetadata(config, pair.model);
    return {
      model,
      thinking: pair.thinking,
      retention,
      cache: metadata?.cache,
      effortCacheSharing: metadata?.effortCacheSharing,
      billing: metadata?.billing,
    };
  };
  const quote = (
    pair: RoutePair,
    mode: RouterMode,
    activity?: RouterActivity,
    options?: {
      live?: Model<Api> | undefined;
      compare?: boolean | undefined;
      shortWork?: boolean | undefined;
      intercom?: boolean | undefined;
    },
  ) => {
    const model = options?.live ?? findPair(pair);
    if (!model) return;
    const policy = effectivePolicy(config, mode, profile);
    const workload = {
      contextTokens,
      outputTokens,
      horizonRequests: policy.horizonRequests,
      outputScale: 1,
    };
    const quoteAt = now();
    const priceCandidate = (attempt: RoutePair, target: Model<Api>) => {
      const facts = targetFor(attempt, target);
      return {
        ...facts,
        reuse: ticket.estimate(facts, contextTokens, workload, quoteAt),
      };
    };
    const rating = ratingFor(pair, activity);
    const incumbent = ticket.incumbent?.pair;
    const currentRating = incumbent
      ? ratingFor(incumbent, activity)
      : undefined;
    const proposed = {
      ...priceCandidate(pair, model),
      outputScale: relativeOutputScale(currentRating, rating),
    };
    let current: PriceCandidate | undefined;
    if (options?.compare && incumbent) {
      const previousModel = findPair(incumbent);
      if (previousModel)
        current = {
          ...priceCandidate(incumbent, previousModel),
          outputScale: 1,
        };
    }
    const comparison =
      current && priceSwitch(current, proposed, workload, policy.returnRule);
    const price = comparison?.move ?? priceHorizon(proposed, workload);
    const physical = model.api !== 'pi-virtual';
    const shortDeltaUsd =
      current &&
      physical &&
      current.model.api !== 'pi-virtual' &&
      options?.shortWork &&
      policy.returnRule !== 'off'
        ? priceShortSwitchDelta(
            {
              ...current,
              reuse: ticket.estimate(
                current,
                contextTokens,
                { horizonRequests: 1 },
                quoteAt,
              ),
            },
            proposed,
            workload,
          )
        : undefined;
    const facts = {
      modelId: physical ? opaqueId([model.provider, model.id]) : undefined,
      effort: physical ? pair.thinking : undefined,
      billing: proposed.billing,
      autoUse: structuredClone(
        autoUseFor(model, mode, modelMetadata(config, pair.model)?.autoUse),
      ),
      quotaHeld: !!holds?.lookup(config, pair.model),
      warm: proposed.reuse.readTokens > 0,
      coldFirstUsd: price?.coldUsd,
      horizonUpperUsd: comparison?.appliedSwitchUsd ?? price?.upperUsd,
      horizonDeltaUsd:
        comparison && comparison.appliedSwitchUsd - comparison.stay.lowerUsd,
      shortDeltaUsd,
      intercomInputUsd:
        options?.intercom && physical
          ? priceInputAtReads(
              proposed,
              contextTokens,
              proposed.reuse.readTokens,
            )
          : undefined,
      score: rating?.score,
    };
    return { price, comparison, rating, facts, proposed };
  };
  const admit = (
    pair: RoutePair,
    mode: RouterMode,
    recovery: boolean,
    live?: Model<Api>,
    activity?: RouterActivity,
  ) => {
    if (
      !(live ? historyBoundary(config, input.context) : historyAllows)(
        pair.model,
      ) ||
      holds?.lookup(config, pair.model)
    )
      return false;
    const model = live ?? findPair(pair);
    if (!model || !permitsOpaqueHistory(config, model.api)) return false;
    if (engine !== 'auto') return true;
    const metadata = modelMetadata(config, pair.model);
    const cap = profile.coldCreditCapUsd;
    const facts =
      metadata?.billing === 'credits' && cap !== undefined
        ? quote(pair, mode, activity, { live: model })?.facts
        : {
            autoUse: autoUseFor(model, mode, metadata?.autoUse),
            billing: metadata?.billing,
          };
    return !!facts && !autoRestriction(facts, mode, recovery, cap);
  };
  return { admit, quote, targetFor, find, now };
};

export type RequestEconomics = ReturnType<typeof createRequestEconomics>;
