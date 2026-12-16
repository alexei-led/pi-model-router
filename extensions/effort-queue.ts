import type { UserMessage } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { userMessageKey } from './context';
import { opaqueId } from './provider-learning';
import type { EffortDirection } from './types';

export type EffortClaim = EffortDirection | 'pre-queue' | undefined;

type Session = Pick<
  ExtensionContext['sessionManager'],
  'getBranch' | 'getSessionId'
>;

/** No transcript or command state is persisted. A duplicate dispatch has no new native user entry. */
export const createEffortQueue = () => {
  let pending:
    | {
        direction: EffortDirection;
        owner: string;
        profile: string;
        length: number;
        ancestry: string;
      }
    | undefined;
  const clear = () => {
    pending = undefined;
  };
  return {
    clear,
    get direction() {
      return pending?.direction;
    },
    queue: (direction: EffortDirection, profile: string, session: Session) => {
      const owner = session.getSessionId?.();
      const ids = session.getBranch().map((entry) => entry.id);
      if (!owner || !ids.every(Boolean)) return false;
      pending = {
        direction,
        owner,
        profile,
        length: ids.length,
        ancestry: opaqueId(ids),
      };
      return true;
    },
    // Advice may outlive the command. Keep its original user boundary, but
    // consume only if this exact step is still pending.
    bind: () => {
      const queued = pending;
      if (!queued) return;
      return (
        user: UserMessage,
        profile: string,
        session: Session,
      ): EffortClaim => {
        const entries = session.getBranch();
        const ids = entries.map((entry) => entry.id);
        if (
          queued.profile !== profile ||
          queued.owner !== session.getSessionId?.() ||
          !ids.every(Boolean) ||
          opaqueId(ids.slice(0, queued.length)) !== queued.ancestry
        ) {
          if (pending === queued) clear();
          return;
        }
        const index = entries.findLastIndex(
          (entry) => entry.type === 'message',
        );
        const latest = entries[index];
        if (
          latest?.type !== 'message' ||
          latest.message?.role !== 'user' ||
          userMessageKey(latest.message.timestamp, latest.message.content) !==
            userMessageKey(user.timestamp, user.content)
        )
          return;
        if (index < queued.length) return 'pre-queue';
        if (pending !== queued) return;
        clear();
        return queued.direction;
      };
    },
  };
};
