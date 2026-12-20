import { describe, expect, it } from 'vitest';
import type { EngineCandidate } from './candidates';
import type { EngineAdvice } from './movement';
import { type EngineInput, selectEngineRoute } from './selection';

const lo: EngineCandidate = {
  id: 'l',
  primaryId: '1',
  tier: 'low',
  score: 1,
  horizonUpperUsd: 1,
  horizonDeltaUsd: -2,
};
const mid: EngineCandidate = {
  id: 'm',
  primaryId: '2',
  tier: 'medium',
  score: 2,
  horizonUpperUsd: 2,
  horizonDeltaUsd: -1,
};
const hi: EngineCandidate = {
  id: 'h',
  primaryId: '3',
  tier: 'high',
  score: 3,
  horizonUpperUsd: 3,
};
const input: EngineInput = {
  engine: 'auto',
  mode: 'balanced',
  tableId: 'm',
  candidates: [lo, mid, hi],
  continuing: true,
  scope: 'owner:branch:policy:task',
  incumbentId: 'l',
  dwellRequests: 0,
};
const up = (
  sequence: number,
  patch: Partial<EngineInput> = {},
  evidence: Partial<EngineAdvice> = {},
) =>
  selectEngineRoute({
    ...input,
    advice: { sequence, tier: 'medium', ...evidence },
    ...patch,
  });
const down = (
  sequence: number,
  patch: Partial<EngineInput> = {},
  evidence: Partial<EngineAdvice> = {},
) =>
  up(
    sequence,
    {
      incumbentId: 'h',
      dwellRequests: 8,
      ...patch,
    },
    { semanticProgress: true, routeProbability: 0.9, ...evidence },
  );

describe('gateMovement: upgrades', () => {
  it.each(['cost', 'balanced', 'quality'] as const)(
    'does not impose dwell on %s upgrades',
    (mode) => {
      const first = up(1, { mode });
      if (mode === 'quality') expect(first.servedId).toBe('h');
      else {
        expect(first).toMatchObject({
          reason: 'votes',
          servedId: 'l',
          proposedId: 'm',
        });
        const moved = up(2, { mode, votes: first.votes });
        expect(moved.servedId).toBe('m');
        expect(moved.votes?.auto).toBeUndefined();
      }
    },
  );

  it('requires relevant top-choice confidence for immediate jumps, never cumulative mass', () => {
    expect(up(1, {}, { tier: 'high', topChoiceConfidence: 0.7 }).servedId).toBe(
      'h',
    );
    expect(up(1, {}, { tier: 'high', routeProbability: 1 }).servedId).toBe('l');
    expect(up(1, {}, { topChoiceConfidence: 0.89 }).servedId).toBe('l');
    expect(up(1, {}, { topChoiceConfidence: 0.9 }).servedId).toBe('m');
    expect(
      up(
        1,
        { policy: { strongAdviceConfidence: 0.99 } },
        { topChoiceConfidence: 0.95 },
      ).servedId,
    ).toBe('l');
    expect(
      up(
        1,
        { candidates: [{ ...lo, score: 0 }, mid] },
        { tier: 'low', topChoiceConfidence: 1 },
      ).servedId,
    ).toBe('l');
    expect(up(1, { policy: { stability: false } }).servedId).toBe('m');
  });

  it('counts only new validated operations; reuse and replays neither multiply nor lose a vote', () => {
    const first = up(3);
    expect(JSON.parse(JSON.stringify(first))).toStrictEqual(first);
    const reused = up(4, { bypass: 'reuse', tableId: 'l', votes: first.votes });
    expect(reused.votes).toEqual(first.votes);
    for (const sequence of [3, 2, -1, Number.NaN]) {
      const duplicate = up(sequence, { votes: reused.votes });
      expect(duplicate).toMatchObject({ servedId: 'l', reason: 'stale' });
      expect(duplicate.votes).toEqual(first.votes);
    }
    expect(up(4, { votes: reused.votes }).servedId).toBe('m');
  });

  it('resets on task, policy, branch, owner, a competing proposal and actual incumbent change', () => {
    const votes = up(1).votes;
    for (const scope of [
      'owner:branch:policy:new',
      'owner:branch:new:task',
      'owner:new:policy:task',
      'new:branch:policy:task',
    ]) {
      expect(up(2, { votes, scope }).votes?.auto?.count).toBe(1);
    }
    expect(up(2, { votes, continuing: false }).servedId).toBe('m');
    const competing = up(2, { votes }, { tier: 'high' });
    expect(competing.votes?.auto).toMatchObject({ targetId: 'h', count: 1 });
    expect(
      up(3, { votes: competing.votes, incumbentId: 'm' }, { tier: 'high' })
        .servedId,
    ).toBe('m');
    expect(up(2, { votes }, { tier: 'low' }).votes?.auto).toBeUndefined();
    expect(up(2, { votes, bypass: 'recovery' }).votes?.auto).toBeUndefined();
  });
});

describe('gateMovement: downgrades and lateral moves', () => {
  it.each([
    ['cost', 1, 0.65, 4],
    ['balanced', 2, 0.9, 8],
    ['quality', 3, 0.95, 16],
  ] as const)(
    'requires fresh %s mass, progress, votes and successful dwell',
    (mode, count, mass, dwell) => {
      const patch: Partial<EngineInput> = { mode, dwellRequests: dwell - 1 };
      const progress = { tier: 'low' as const, routeProbability: mass };
      expect(
        down(1, patch, { ...progress, routeProbability: mass - 0.01 }).reason,
      ).toBe('mass');
      expect(
        down(1, patch, { ...progress, semanticProgress: undefined }).reason,
      ).toBe('progress');
      for (let i = 1; i <= count; i++) {
        const held = down(i, patch, progress);
        expect(held.servedId).toBe('h');
        expect(held.reason).toBe(i === count ? 'dwell' : 'votes');
        patch.votes = held.votes;
      }
      const stale = down(count, { ...patch, dwellRequests: dwell }, progress);
      expect(stale.servedId).toBe('h');
      expect(
        down(count + 1, { ...patch, dwellRequests: dwell }, progress).servedId,
      ).toBe('l');
    },
  );

  it('does not carry stale progress or confidence into a later downgrade', () => {
    const votes = down(1).votes;
    const held = down(2, { votes }, { semanticProgress: false });
    expect(held.reason).toBe('progress');
    expect(held.votes?.auto).toBeUndefined();
    expect(down(3, { votes: held.votes }).reason).toBe('votes');
    expect(
      down(
        2,
        { votes },
        { routeProbability: undefined, topChoiceConfidence: 1 },
      ).reason,
    ).toBe('mass');
    expect(
      down(
        1,
        {
          policy: {
            downgradeVotes: 1,
            downgradeMass: 0.6,
            minDwellRequests: 1,
          },
          dwellRequests: 1,
        },
        { routeProbability: 0.6 },
      ).servedId,
    ).toBe('m');
  });

  it('requires explicit comparable payback, not a difference of price upper bounds', () => {
    for (const horizonDeltaUsd of [
      undefined,
      0,
      1,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
    ]) {
      const candidates = [hi, { ...mid, horizonDeltaUsd }];
      expect(down(1, { candidates, mode: 'cost' })).toMatchObject({
        servedId: 'h',
        reason: 'payback',
      });
    }
    expect(down(1, { mode: 'cost' }).servedId).toBe('m');
  });

  it('compares capability before tiers; lateral needs dwell and savings unless the primary is unchanged', () => {
    const lateral = { ...mid, score: 3 };
    const candidates = [hi, lateral];
    expect(down(1, { candidates, dwellRequests: 7 }).reason).toBe('dwell');
    expect(
      down(1, { candidates: [hi, { ...lateral, horizonDeltaUsd: 0 }] }).reason,
    ).toBe('payback');
    expect(down(1, { candidates }, { semanticProgress: false }).servedId).toBe(
      'm',
    );
    expect(
      down(1, {
        candidates: [hi, { ...lateral, primaryId: hi.primaryId }],
        dwellRequests: 0,
      }).servedId,
    ).toBe('m');
    expect(
      down(1, { candidates: [{ ...hi, score: undefined }, mid] }),
    ).toMatchObject({ servedId: hi.id, reason: 'unrated-incumbent' });
  });

  it('never holds an invalid, unavailable, restricted, or unrelated incumbent', () => {
    for (const incumbent of [
      { ...hi, quotaHeld: true },
      { ...hi, autoUse: { balanced: 'excluded' as const } },
      { ...hi, cell: 'docs' as const },
      { ...hi, billing: 'credits' as const },
    ]) {
      expect(
        down(
          1,
          { candidates: [mid, incumbent], coldCreditCapUsd: 0 },
          { semanticProgress: false },
        ).servedId,
      ).toBe('m');
    }
    expect(down(1, { incumbentId: 'absent' }).servedId).toBe('m');
    expect(down(1, { continuing: false }).servedId).toBe('m');
  });
});

it('Shadow serves Table and reports Auto after gates, maintaining independent ballots only until a live move', () => {
  const first = up(1, { engine: 'shadow', tableId: 'l' });
  expect(first.servedId).toBe('l');
  expect(first.shadow).toMatchObject({
    proposedId: 'm',
    servedId: 'l',
    reason: 'votes',
  });
  const second = up(2, { engine: 'shadow', tableId: 'l', votes: first.votes });
  expect(second.servedId).toBe('l');
  expect(second.shadow?.servedId).toBe('m');
  const moved = up(3, { engine: 'shadow', votes: second.votes });
  expect(moved.servedId).toBe('m');
  expect(moved.votes?.auto).toBeUndefined();
  const both = up(1, {
    engine: 'shadow',
    tableId: 'h',
    policy: { stability: true },
  });
  expect(both.votes?.table?.targetId).toBe('h');
  expect(both.votes?.auto?.targetId).toBe('m');
});
