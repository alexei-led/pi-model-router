import { createHash } from 'node:crypto';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { responseModelDiffers } from './context';
import { type CacheTarget, createCacheTracker } from './economics/cache';
import type { EngineVotes } from './engine/selection';
import type {
  GenerationDiagnostics,
  RoutePair,
  RouterActivity,
  RouterConfig,
} from './types';

export const branchIds = (
  entries: ReturnType<ExtensionContext['sessionManager']['getBranch']>,
) =>
  entries
    .filter(
      (entry) => entry.type !== 'custom' || entry.customType !== 'router-state',
    )
    .map((entry) => entry.id);

export const opaqueId = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);

interface LearningRequest {
  config: RouterConfig;
  policy: string;
  identity: { owner?: string; branch: readonly string[]; turn?: string };
  context: Context;
  nowMs: number;
}

interface Incumbent {
  pair: RoutePair;
  cell: RouterActivity | undefined;
  turn: string;
  dwell: number;
  votes: EngineVotes | undefined;
  scope: string;
  outputTokens: number;
}

interface Success {
  target: CacheTarget;
  generation: GenerationDiagnostics;
  message: AssistantMessage;
  nowMs: number;
  pair: RoutePair;
  cell: RouterActivity | undefined;
  scope: string;
  continuing: boolean;
  votes: EngineVotes | undefined;
}

/** Retain neither the transcript nor a branch vector. A native leaf is immutable. */
interface Anchor {
  config: RouterConfig;
  policy: string;
  owner: string;
  index: number;
  ancestry: string;
  length: number;
  digest: string;
  incumbent: Incumbent;
}

// Pi stamps thinkingLevel on the returned message after stream.result().
const prefix = (context: Context, length: number, reply: AssistantMessage) =>
  opaqueId([
    context.systemPrompt,
    context.tools,
    context.messages.slice(0, length),
    reply.provider,
    reply.model,
    reply.timestamp,
    reply.stopReason,
    reply.content,
  ]);

/** Single native runtime. New requests and resets invalidate outstanding tickets. */
export const createProviderLearning = () => {
  const cache = createCacheTracker();
  let anchor: Anchor | undefined;
  let sequence = 0;
  const reset = () => {
    sequence++;
    anchor = undefined;
    cache.reset();
  };
  const begin = ({
    config,
    policy,
    identity,
    context,
    nowMs,
  }: LearningRequest) => {
    const { owner, branch, turn } = identity;
    const native = owner && turn && branch.length && branch.every(Boolean);
    const previous = context.messages.findLast(
      (entry) => entry.role === 'assistant',
    );
    if (
      anchor &&
      (anchor.config !== config ||
        anchor.policy !== policy ||
        anchor.owner !== owner ||
        !native ||
        opaqueId(branch.slice(0, anchor.index)) !== anchor.ancestry ||
        !previous ||
        responseModelDiffers(previous) ||
        context.messages[anchor.length - 1] !== previous ||
        prefix(context, anchor.length - 1, previous) !== anchor.digest)
    )
      reset();
    const incumbent = anchor?.incumbent;
    const ticket = ++sequence;
    const observation = cache.begin({ owner, branch, nowMs });
    const complete = (success?: Success) => {
      if (ticket !== sequence) return;
      sequence++;
      if (!success || !native || !owner || !turn) {
        observation.complete({ status: 'failed' });
        return;
      }
      const {
        target,
        generation,
        pair,
        cell,
        message,
        votes,
        continuing,
        scope,
      } = success;
      if (
        generation.modelMismatch ||
        generation.contextTruncated ||
        generation.delegatedThinking !== target.thinking ||
        message.stopReason === 'error' ||
        message.stopReason === 'aborted'
      ) {
        reset();
        return;
      }
      const loss = observation.complete({
        status: 'success',
        cacheWrite1h: message.usage.cacheWrite1h,
        target,
        generation,
        nowMs: success.nowMs,
      });
      const stayed =
        continuing &&
        incumbent &&
        incumbent.pair.model === pair.model &&
        incumbent.pair.thinking === pair.thinking;
      anchor = {
        config,
        policy,
        owner,
        index: branch.length,
        ancestry: opaqueId(branch),
        length: context.messages.length + 1,
        digest: prefix(context, context.messages.length, message),
        incumbent: {
          turn,
          scope,
          pair,
          cell,
          outputTokens: generation.outputTokens,
          dwell: stayed ? incumbent.dwell + 1 : 1,
          votes: stayed ? votes : undefined,
        },
      };
      return loss;
    };
    return {
      get active() {
        return ticket === sequence;
      },
      get incumbent() {
        return ticket === sequence ? incumbent : undefined;
      },
      sequence: ticket,
      estimate: observation.estimate,
      complete,
    };
  };
  return { begin, reset };
};

export type LearningTicket = ReturnType<
  ReturnType<typeof createProviderLearning>['begin']
>;
