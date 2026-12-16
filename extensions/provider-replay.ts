import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { routerReplay } from './observability/replay';
import { branchIds, opaqueId } from './provider-learning';
import type { RoutingDecision } from './types';

type NativeSession = Pick<
  ExtensionContext['sessionManager'],
  'getSessionId' | 'getBranch'
>;

/** One native ancestry digest, never a transcript or a serialized replay. */
export const createRuntimeReplay = () => {
  const recorder = routerReplay.createRecorder();
  let anchor: { owner: string; length: number; ancestry: string } | undefined;
  let epoch = 0;
  const reset = () => {
    epoch++;
    anchor = undefined;
    recorder.reset();
  };
  const align = (session: NativeSession, expectedOwner?: string) => {
    try {
      const owner = session.getSessionId?.();
      const branch = branchIds(session.getBranch());
      if (
        !owner ||
        !branch.length ||
        !branch.every(Boolean) ||
        (expectedOwner && owner !== expectedOwner)
      ) {
        reset();
        return;
      }
      const ancestry = opaqueId(branch);
      if (anchor) {
        const prefix =
          anchor.length === branch.length
            ? ancestry
            : opaqueId(branch.slice(0, anchor.length));
        if (anchor.owner !== owner || anchor.ancestry !== prefix) reset();
      }
      anchor = { owner, length: branch.length, ancestry };
      return anchor;
    } catch {
      // A torn-down session may throw. Telemetry must not fail a reply.
      reset();
      return;
    }
  };
  return {
    reset,
    get size() {
      return recorder.size;
    },
    begin: (session: NativeSession, owner: string) => {
      if (!align(session, owner)) return;
      const ticket = ++epoch;
      return (decision: RoutingDecision) => {
        if (ticket !== epoch) return;
        align(session, owner);
        if (ticket !== epoch) return;
        epoch++;
        recorder.record(decision.engine, decision);
      };
    },
    export: (session: NativeSession, path: string) => {
      align(session);
      return recorder.export(path);
    },
  };
};
