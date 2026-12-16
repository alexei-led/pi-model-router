import { describe, expect, it } from 'vitest';
import type { EngineCandidate } from './candidates';
import { type EngineInput, selectEngineRoute } from './selection';

const a: EngineCandidate = {
  id: 'a',
  primaryId: '1',
  tier: 'high',
  score: 3,
  billing: 'credits',
  horizonUpperUsd: 4,
};
const b: EngineCandidate = {
  id: 'b',
  primaryId: '2',
  tier: 'medium',
  score: 2,
  billing: 'plan',
  horizonUpperUsd: 2,
};
const c: EngineCandidate = {
  id: 'c',
  primaryId: '3',
  tier: 'low',
  score: 1,
  billing: 'unknown',
  horizonUpperUsd: 1,
};
const input: EngineInput = {
  tableId: 'a',
  candidates: [a, b, c],
  mode: 'balanced',
  scope: 's',
  continuing: false,
  dwellRequests: 0,
  advice: { sequence: 1, tier: 'medium' },
};
const auto = (patch: Partial<EngineInput> = {}) =>
  selectEngineRoute({ ...input, engine: 'auto', ...patch });

describe('selectEngineRoute', () => {
  it('leaves unconfigured Table untouched even on continuation or a duplicate operation', () => {
    const current = { ...input, continuing: true, incumbentId: 'c' };
    const result = selectEngineRoute(current);
    expect(result).toMatchObject({
      engine: 'table',
      proposedId: 'a',
      servedId: 'a',
      reason: 'table',
    });
    expect(
      selectEngineRoute({ ...current, votes: result.votes }).servedId,
    ).toBe('a');
    expect(auto().servedId).toBe('b');
    expect(
      selectEngineRoute({ ...current, policy: { stability: true } }),
    ).toMatchObject({ proposedId: 'a', servedId: 'c', reason: 'votes' });
  });

  it('uses accepted demand, not the Table ID, and ranks unmet demand before billing', () => {
    for (const mode of ['cost', 'balanced', 'quality'] as const) {
      expect(
        auto({ mode, advice: { sequence: 1, tier: 'high' } }),
      ).toMatchObject({ demand: 3, servedId: 'a' });
      expect(
        auto({
          mode,
          candidates: [
            { ...a, score: 1.95 },
            { ...b, score: 1.8 },
          ],
        }).servedId,
      ).toBe('a');
    }
    expect(
      auto({
        advice: { sequence: 1, tier: 'micro' },
        candidates: [
          { ...a, score: undefined },
          { ...c, score: 0 },
        ],
      }),
    ).toMatchObject({ demand: 0, servedId: 'c' });
  });

  it('requires known plan prices in Balanced, not Cost; neither credits nor missing billing is free', () => {
    const expensive = { ...b, horizonUpperUsd: 9 };
    expect(auto({ candidates: [a, expensive] }).servedId).toBe('b');
    const unpriced = { ...b, horizonUpperUsd: undefined };
    expect(auto({ mode: 'cost', candidates: [a, unpriced] }).servedId).toBe(
      'b',
    );
    expect(auto({ candidates: [a, unpriced] }).servedId).toBe('a');
    expect(
      auto({ candidates: [a, { ...b, billing: undefined }] }).servedId,
    ).toBe('b');
    for (const price of [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      9,
    ]) {
      expect(
        auto({
          candidates: [a, { ...b, billing: 'unknown', horizonUpperUsd: price }],
        }).servedId,
      ).toBe('a');
    }
  });

  it('limits Quality headroom to half a point for demand at least medium', () => {
    expect(auto({ mode: 'quality' }).servedId).toBe('a');
    expect(
      auto({ mode: 'quality', candidates: [a, { ...b, score: 2.5 }] }).servedId,
    ).toBe('b');
    expect(
      auto({
        mode: 'quality',
        advice: { sequence: 1, tier: 'low' },
        candidates: [a, { ...b, score: 1 }],
      }).servedId,
    ).toBe('b');
  });

  it('uses only the accepted activity or its same-tier generic fallback', () => {
    const review = {
      ...b,
      id: 'r',
      primaryId: '4',
      cell: 'review' as const,
      score: 1,
    };
    const unrelated = {
      ...b,
      id: 'x',
      primaryId: '5',
      cell: 'docs' as const,
      score: 3,
      horizonUpperUsd: 0,
    };
    const candidates = [a, b, review, unrelated];
    expect(
      auto({
        candidates,
        advice: { sequence: 1, tier: 'medium', activity: 'review' },
      }).servedId,
    ).toBe('a');
    expect(auto({ candidates }).servedId).toBe('b');
    expect(
      auto({
        candidates,
        advice: { sequence: 1, tier: 'low', activity: 'review' },
      }).servedId,
    ).toBe('r');
    expect(
      auto({ tableId: 'x', candidates: [{ ...unrelated, score: undefined }] }),
    ).toMatchObject({ reason: 'activity' });
  });

  it('breaks ties by valid continuing incumbent then stable order; allows deterministic JSON replay', () => {
    const tied = {
      ...b,
      billing: a.billing,
      horizonUpperUsd: a.horizonUpperUsd,
    };
    const request = {
      ...input,
      engine: 'auto' as const,
      candidates: [a, tied],
      incumbentId: 'b',
    };
    const before = JSON.stringify(request);
    expect(selectEngineRoute(request).servedId).toBe('a');
    expect(auto({ ...request, continuing: true }).proposedId).toBe('b');
    expect(auto({ ...request, candidates: [tied, a] }).servedId).toBe('b');
    expect(
      auto({
        candidates: [
          { ...a, horizonUpperUsd: undefined },
          { ...tied, horizonUpperUsd: undefined },
        ],
      }).servedId,
    ).toBe('a');
    expect(selectEngineRoute(JSON.parse(before))).toEqual(
      selectEngineRoute(request),
    );
    expect(JSON.stringify(request)).toBe(before);
  });

  it('uses permitted Table when unrated, never substitutes a forbidden Table or invents an unrated competitor', () => {
    const candidates = [
      { ...a, score: undefined },
      { ...b, score: Number.NaN },
      { ...c, score: 4 },
    ];
    expect(auto({ candidates })).toMatchObject({
      reason: 'unrated-table',
      servedId: 'a',
    });
    const blocked = [
      { ...a, quotaHeld: true },
      { ...b, score: undefined },
    ];
    expect(auto({ candidates: blocked })).toMatchObject({
      reason: 'quota-held',
    });
    expect(auto({ candidates: blocked }).servedId).toBeUndefined();
    expect(
      auto({ candidates: blocked, continuing: true, incumbentId: 'b' }),
    ).toMatchObject({ reason: 'unrated-incumbent', servedId: 'b' });
    expect(auto({ candidates: [{ ...a, quotaHeld: true }, b] }).servedId).toBe(
      'b',
    );
  });

  it('uses resolved destinations for Auto and Shadow without changing Table or admitting a different incumbent cell', () => {
    const generic = { ...a, activityEligible: true };
    const ops = { ...b, cell: 'ops' as const, activityEligible: true };
    const other = {
      ...generic,
      id: 'other',
      primaryId: 'other',
      cell: 'ops' as const,
      activityEligible: false,
      horizonUpperUsd: 0,
    };
    const request = {
      tableId: ops.id,
      candidates: [generic, ops, other],
      advice: { sequence: 1, tier: 'high' as const, activity: 'ops' as const },
      continuing: true,
      incumbentId: other.id,
    };
    expect(auto(request).servedId).toBe(generic.id);
    expect(auto({ ...request, engine: 'shadow' })).toMatchObject({
      servedId: ops.id,
      shadow: { servedId: generic.id },
    });
    for (const invalid of [
      { ...other, activityEligible: true },
      { ...other, activityEligible: undefined },
    ])
      expect(
        auto({ ...request, candidates: [generic, ops, invalid] }).reason,
      ).toBe('invalid-matrix');
  });

  it('never ranks the actual fallback and never holds it when disallowed', () => {
    const fallback = {
      ...c,
      id: 'f',
      primaryId: '4',
      score: 3,
      billing: 'plan' as const,
      horizonUpperUsd: 0,
    };
    const patch = {
      continuing: true,
      incumbentId: fallback.id,
      fallbackIncumbent: fallback,
    };
    expect(auto(patch)).toMatchObject({
      proposedId: b.id,
      servedId: fallback.id,
      reason: 'progress',
    });
    expect(auto({ ...patch, policy: { stability: false } }).servedId).toBe(
      b.id,
    );
    for (const fallbackIncumbent of [
      { ...fallback, quotaHeld: true },
      { ...fallback, autoUse: { balanced: 'excluded' as const } },
      { ...fallback, billing: 'credits' as const },
    ]) {
      const blocked = { ...patch, coldCreditCapUsd: 0, fallbackIncumbent };
      expect(auto(blocked).servedId).toBe(b.id);
      expect(
        auto({ ...blocked, bypass: 'reuse', tableId: fallback.id }).servedId,
      ).toBeUndefined();
    }
  });

  it('rejects stale/missing and ambiguous matrix identities before ranking', () => {
    for (const candidates of [
      [],
      [b],
      [a, { ...b, id: a.id }],
      [a, { ...b, tier: a.tier }],
      Array.from({ length: 33 }, () => a),
    ]) {
      expect(auto({ candidates })).toEqual({
        engine: 'auto',
        reason: 'invalid-matrix',
      });
    }
  });
});

describe('automatic restrictions', () => {
  const excluded = { ...a, autoUse: { balanced: 'excluded' as const } };
  const recovery = { ...a, autoUse: { balanced: 'recovery-only' as const } };

  it.each([
    'pin',
    'control',
    'budget',
    'invalid-continuation',
    'native',
    'no-advice',
    'reuse',
    'recovery',
  ] as const)(
    'preserves D1 %s, without overriding hard restrictions',
    (bypass) => {
      expect(auto({ bypass })).toMatchObject({
        servedId: 'a',
        reason: 'bypass',
      });
      const result = auto({ bypass, candidates: [excluded, b] });
      expect(result.reason).toBe('excluded');
      expect(result.servedId).toBeUndefined();
      expect(
        auto({ bypass, candidates: [{ ...a, quotaHeld: true }, b] }).servedId,
      ).toBeUndefined();
    },
  );

  it('does not rank without an advisor; recovery-only requires real recovery in its configured mode', () => {
    expect(auto({ advice: undefined }).servedId).toBe('a');
    const candidates = [recovery, b];
    expect(auto({ candidates, bypass: 'native' }).reason).toBe('recovery-only');
    expect(auto({ candidates, bypass: 'recovery' }).servedId).toBe('a');
    expect(auto({ candidates, mode: 'quality' }).servedId).toBe('a');
    expect(
      auto({ candidates, advice: { sequence: 1, tier: 'high' } }).servedId,
    ).toBe('b');
    expect(
      auto({ candidates: [excluded, b], advice: { sequence: 1, tier: 'high' } })
        .servedId,
    ).toBe('b');
  });

  it('enforces the cold credit cap inclusively, even on bypass, without assuming plan or warm costs', () => {
    const cold = (patch: Partial<EngineCandidate>) =>
      auto({
        candidates: [{ ...a, ...patch }, b],
        coldCreditCapUsd: 1,
        bypass: 'pin',
      });
    expect(cold({ coldFirstUsd: 1 }).servedId).toBe('a');
    expect(cold({ coldFirstUsd: 1.01 }).reason).toBe('cold-credit-cap');
    expect(cold({ coldFirstUsd: 1.01 }).servedId).toBeUndefined();
    expect(cold({ warm: true }).servedId).toBe('a');
    expect(cold({ billing: 'plan' }).servedId).toBe('a');
    expect(cold({ billing: 'unknown' }).servedId).toBe('a');
    for (const coldFirstUsd of [undefined, -1, Number.NaN])
      expect(cold({ coldFirstUsd }).reason).toBe('cold-credit-unknown');
    expect(
      auto({ coldCreditCapUsd: 0, advice: { sequence: 1, tier: 'high' } })
        .servedId,
    ).toBe('b');
  });

  it('keeps live Table and Shadow independent of Auto-only restrictions but not quota', () => {
    const request = { ...input, candidates: [excluded], coldCreditCapUsd: 0 };
    expect(selectEngineRoute(request).servedId).toBe('a');
    const decision = selectEngineRoute({ ...request, engine: 'shadow' });
    expect(decision.servedId).toBe('a');
    expect(decision.shadow).toEqual({ reason: 'excluded', proposedId: 'a' });
    expect(
      selectEngineRoute({ ...request, candidates: [{ ...a, quotaHeld: true }] })
        .servedId,
    ).toBeUndefined();
  });
});
