import { describe, expect, it } from 'vitest';
import type { EngineCandidate } from './candidates';
import { type EngineInput, selectEngineRoute } from './selection';

const light = {
  id: 'light',
  primaryId: 'home-low',
  modelId: 'home',
  effort: 'low',
  tier: 'low',
  score: 1,
  horizonUpperUsd: 1,
} satisfies EngineCandidate;
const step = {
  ...light,
  id: 'step',
  primaryId: 'home-medium',
  effort: 'medium',
  tier: 'medium',
  score: 2,
  horizonUpperUsd: 4,
} satisfies EngineCandidate;
const heavy = {
  ...light,
  id: 'heavy',
  primaryId: 'away-high',
  modelId: 'away',
  effort: 'high',
  tier: 'high',
  score: 3,
  horizonUpperUsd: 3,
} satisfies EngineCandidate;

const initial = {
  engine: 'auto',
  tableId: step.id,
  candidates: [step, light, heavy],
  mode: 'balanced',
  scope: 'owner:branch:task:policy',
  continuing: false,
  dwellRequests: 0,
  advice: { sequence: 1, tier: 'low', topChoiceConfidence: 0.75 },
} satisfies EngineInput;

const review = {
  ...initial,
  tableId: heavy.id,
  continuing: true,
  incumbentId: light.id,
  advice: { sequence: 2, tier: 'medium', topChoiceConfidence: 0.75 },
  policy: { upgradeVotes: 1 },
} satisfies EngineInput;

describe('Adaptive Auto', () => {
  it('fits a fresh turn to the lightest adequate effort when the comparable same-model price ties', () => {
    const request = {
      ...initial,
      candidates: [{ ...step, horizonUpperUsd: 1 }, light, heavy],
    };
    expect(selectEngineRoute(request).servedId).toBe(light.id);
    expect(selectEngineRoute({ ...request, advice: undefined }).servedId).toBe(
      step.id,
    );
    const unrated = [
      { ...step, horizonUpperUsd: 1 },
      { ...light, score: undefined },
      heavy,
    ];
    expect(
      selectEngineRoute({ ...request, candidates: unrated }).servedId,
    ).toBe(step.id);
    expect(selectEngineRoute({ ...request, engine: 'shadow' })).toMatchObject({
      servedId: step.id,
      shadow: { servedId: light.id },
    });
  });

  it('prefers sufficient incumbent-model effort for ordinary advice, without skipping votes', () => {
    const request = { ...review, policy: undefined };
    const first = selectEngineRoute(request);
    expect(first).toMatchObject({
      proposedId: step.id,
      servedId: light.id,
      reason: 'votes',
    });
    const second = {
      ...request,
      advice: { ...request.advice, sequence: 3 },
      votes: first.votes,
    };
    expect(selectEngineRoute(second).servedId).toBe(step.id);
    expect(
      selectEngineRoute({ ...request, mode: 'cost', policy: review.policy })
        .servedId,
    ).toBe(step.id);
    expect(selectEngineRoute({ ...second, engine: 'shadow' })).toMatchObject({
      servedId: heavy.id,
      shadow: { servedId: step.id },
    });
  });

  it('takes a sufficient direct route for decisive advice or Quality, preserving payment preferences', () => {
    expect(
      selectEngineRoute({
        ...review,
        policy: undefined,
        advice: { ...review.advice, topChoiceConfidence: 0.9 },
      }).servedId,
    ).toBe(heavy.id);
    expect(
      selectEngineRoute({
        ...review,
        policy: undefined,
        advice: { ...review.advice, tier: 'high' },
        candidates: [light, { ...step, score: 3 }, heavy],
      }).servedId,
    ).toBe(heavy.id);
    expect(selectEngineRoute({ ...review, mode: 'quality' }).servedId).toBe(
      heavy.id,
    );
    expect(
      selectEngineRoute({
        ...review,
        candidates: [light, step, { ...heavy, billing: 'plan' }],
      }).servedId,
    ).toBe(heavy.id);
  });

  it('never borrows effort across providers, disallowed cells, unrated effort or accepted activities', () => {
    for (const alternative of [
      { ...step, modelId: 'different-provider/home' },
      { ...step, modelId: undefined },
      { ...step, effort: undefined },
      { ...step, score: undefined },
      { ...step, score: 1.5 },
      { ...step, quotaHeld: true },
      { ...step, autoUse: { balanced: 'excluded' as const } },
      { ...step, cell: 'docs' as const },
    ]) {
      expect(
        selectEngineRoute({
          ...review,
          candidates: [light, alternative, heavy],
          advice: { ...review.advice, activity: 'code' },
        }).servedId,
      ).toBe(heavy.id);
    }
    expect(
      selectEngineRoute({
        ...review,
        bypass: 'control',
      }).servedId,
    ).toBe(heavy.id);
  });

  const cheaper = {
    ...step,
    horizonUpperUsd: 2,
    shortDeltaUsd: 0.01,
    horizonDeltaUsd: -0.03,
  };
  const down = {
    ...review,
    tableId: cheaper.id,
    incumbentId: heavy.id,
    dwellRequests: 10,
    candidates: [cheaper, heavy],
    advice: {
      ...review.advice,
      semanticProgress: true,
      routeProbability: 0.95,
    },
    policy: { downgradeVotes: 1 },
  } satisfies EngineInput;

  it('holds a short move that would not repay the way back, but allows a justified sustained move', () => {
    expect(selectEngineRoute(down).servedId).toBe(cheaper.id);
    const short = { ...down, advice: { ...down.advice, shortWork: true } };
    expect(selectEngineRoute(short)).toMatchObject({
      proposedId: cheaper.id,
      servedId: heavy.id,
      reason: 'payback',
    });
    expect(selectEngineRoute({ ...short, engine: 'shadow' })).toMatchObject({
      servedId: cheaper.id,
      shadow: { servedId: heavy.id, reason: 'payback' },
    });
    for (const shortDeltaUsd of [undefined, 0, Number.NaN]) {
      expect(
        selectEngineRoute({
          ...short,
          candidates: [{ ...cheaper, shortDeltaUsd }, heavy],
        }).servedId,
      ).toBe(heavy.id);
    }
    expect(
      selectEngineRoute({
        ...short,
        candidates: [{ ...cheaper, shortDeltaUsd: -0.01 }, heavy],
      }).servedId,
    ).toBe(cheaper.id);
    expect(
      selectEngineRoute({
        ...short,
        policy: { ...short.policy, returnRule: 'apply' },
      }).servedId,
    ).toBe(heavy.id);
    for (const returnRule of ['shadow', 'off'] as const) {
      expect(
        selectEngineRoute({ ...short, policy: { ...short.policy, returnRule } })
          .servedId,
      ).toBe(cheaper.id);
    }
  });

  const payer = {
    ...light,
    score: 2,
    horizonUpperUsd: 2.5,
    shortDeltaUsd: -0.02,
  };
  const withCompetitor = {
    ...down,
    candidates: [cheaper, payer, heavy],
    advice: { ...down.advice, shortWork: true },
  } satisfies EngineInput;

  it('starts a fresh ballot for the viable short target, then counts new matching advice', () => {
    const request = {
      ...withCompetitor,
      policy: { downgradeVotes: 2 },
      votes: {
        scope: down.scope,
        sequence: 1,
        auto: {
          incumbentId: heavy.id,
          targetId: cheaper.id,
          direction: 'down',
          count: 1,
        },
      },
    } satisfies EngineInput;
    const first = selectEngineRoute(request);
    expect(first).toMatchObject({
      proposedId: payer.id,
      servedId: heavy.id,
      reason: 'votes',
      votes: { auto: { targetId: payer.id, count: 1 } },
    });
    expect(
      selectEngineRoute({
        ...request,
        advice: { ...request.advice, sequence: 3 },
        votes: first.votes,
      }).servedId,
    ).toBe(payer.id);
  });

  it('does not trade away fit, eligibility, or payback evidence for a short alternative', () => {
    for (const candidates of [
      [cheaper, { ...payer, quotaHeld: true }, heavy],
      [cheaper, { ...payer, cell: 'docs' as const }, heavy],
      [cheaper, { ...payer, score: undefined }, heavy],
      [cheaper, { ...payer, score: 1.9 }, heavy],
      [cheaper, { ...payer, shortDeltaUsd: undefined }, heavy],
      [{ ...cheaper, billing: 'plan' as const }, payer, heavy],
    ]) {
      expect(
        selectEngineRoute({ ...withCompetitor, candidates }),
      ).toMatchObject({
        proposedId: cheaper.id,
        servedId: heavy.id,
        reason: 'payback',
      });
    }
    expect(
      selectEngineRoute({
        ...withCompetitor,
        mode: 'quality',
        dwellRequests: 20,
        candidates: [{ ...cheaper, score: 2.5 }, payer, heavy],
      }),
    ).toMatchObject({
      proposedId: cheaper.id,
      servedId: heavy.id,
      reason: 'payback',
    });
    expect(
      selectEngineRoute({ ...withCompetitor, dwellRequests: 1 }),
    ).toMatchObject({
      proposedId: cheaper.id,
      servedId: heavy.id,
      reason: 'dwell',
    });
    expect(
      selectEngineRoute({
        ...withCompetitor,
        advice: { ...withCompetitor.advice, semanticProgress: false },
      }),
    ).toMatchObject({
      proposedId: cheaper.id,
      servedId: heavy.id,
      reason: 'progress',
    });
  });

  it('will not downgrade through missing exact capability or use a return estimate to block needed capability', () => {
    for (const candidates of [
      [{ ...cheaper, score: undefined }, heavy],
      [cheaper, { ...heavy, score: undefined }],
    ]) {
      expect(selectEngineRoute({ ...down, candidates }).servedId).toBe(
        heavy.id,
      );
    }
    expect(
      selectEngineRoute({
        ...review,
        candidates: [light, { ...heavy, shortDeltaUsd: 0.01 }],
        advice: { ...review.advice, shortWork: true },
      }).servedId,
    ).toBe(heavy.id);
  });
});
