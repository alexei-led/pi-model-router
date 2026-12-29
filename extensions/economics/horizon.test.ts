import { describe, expect, it } from 'vitest';
import { model, required } from '../test/fixtures';
import { runtimeCosts } from '../test/runtime-catalog';
import {
  type PriceCandidate,
  priceHorizon,
  priceShortSwitchDelta,
  priceSwitch,
} from './horizon';

const sol: PriceCandidate = {
  model: model('gpt-6.2-sol', { cost: required(runtimeCosts['gpt-6.2-sol']) }),
  thinking: 'high',
  cache: { mode: 'explicit' },
  billing: 'plan',
  reuse: { readTokens: 100_000 },
};
const terra: PriceCandidate = {
  model: model('gpt-6.1-terra', {
    cost: required(runtimeCosts['gpt-6.1-terra']),
  }),
  thinking: 'medium',
  cache: { mode: 'explicit' },
  billing: 'credits',
};
const workload = {
  contextTokens: 100_000,
  outputTokens: 2_000,
  horizonRequests: 5,
};

describe('priceHorizon', () => {
  it('prices only the explicit new prefix as writes, and includes output once per request', () => {
    const result = required(
      priceHorizon(
        { ...terra, reuse: { readTokens: 60_000, laterHitRate: 0.5 } },
        { ...workload, prefixTokens: 80_000 },
      ),
    );
    // 20k regular, 60k read, 20k written, 2k output.
    expect(result.firstUsd).toBeCloseTo(0.02 + 0.003 + 0.025 + 0.01, 10);
    expect(result.writePremiumUsd).toBeCloseTo(0.024, 10);
    expect(result.laterUsd).toBeCloseTo(0.02 + 0.002 + 0.05 + 0.01, 10);
    expect(result.laterWritePremiumUsd).toBeCloseTo(0.048, 10);
    expect(result.upperUsd).toBeCloseTo(
      result.firstUsd + 4 * result.laterUsd,
      10,
    );
    expect(result.lowerUsd).toBe(result.upperUsd);
    expect(result.coldUsd).toBeCloseTo(0.13, 10);
    expect(result.billing).toBe('credits');
  });

  it('prices Anthropic one-hour writes in cold, partial, later and return scenarios', () => {
    const current: PriceCandidate = {
      ...terra,
      model: model('anthropic-fixture', {
        api: 'anthropic-messages',
        cost: { input: 4, output: 8, cacheRead: 0.4, cacheWrite: 5 },
      }),
      retention: 'long',
      reuse: {
        readTokens: 60_000,
        laterHitRate: 0.5,
        returnLossTokens: 20_000,
      },
    };
    const input = { ...workload, prefixTokens: 80_000 };
    const price = required(priceHorizon(current, input));
    expect(price.coldUsd).toBeCloseTo(0.08 + 0.64 + 0.016, 10);
    expect(price.firstUsd).toBeCloseTo(0.08 + 0.024 + 0.16 + 0.016, 10);
    expect(price.laterUsd).toBeCloseTo(0.08 + 0.016 + 0.32 + 0.016, 10);
    expect(priceSwitch(current, terra, input)?.returnPenaltyUsd).toBeCloseTo(
      0.16 - 0.008,
      10,
    );
    const short = required(
      priceHorizon({ ...current, retention: 'short' }, input),
    );
    expect(short.coldUsd).toBeCloseTo(0.08 + 0.4 + 0.016, 10);
    const unsupported = model('unsupported', {
      ...current.model,
      ...{ compat: { supportsLongCacheRetention: false } },
    });
    expect(
      priceHorizon({ ...current, model: unsupported }, input)?.coldUsd,
    ).toBe(short.coldUsd);
    expect(priceHorizon({ ...terra, retention: 'long' }, input)).toEqual(
      priceHorizon(terra, input),
    );
    expect(
      priceHorizon({ ...current, cache: undefined }, input)?.upperUsd,
    ).toBeCloseTo(5 * price.coldUsd, 10);
  });

  it('prices automatic misses as regular input and clamps reuse to the current prefix', () => {
    const price = required(
      priceHorizon(
        { ...sol, cache: { mode: 'automatic' } },
        { ...workload, prefixTokens: 10_000 },
      ),
    );
    expect(price.readTokens).toBe(10_000);
    expect(price.firstUsd).toBeCloseTo(0.18 + 0.001 + 0.02, 10);
    expect(price.coldUsd).toBeCloseTo(0.22, 10);
    expect(price.writePremiumUsd).toBe(0);
    expect(price.billing).toBe('plan');
  });

  it.each([0, Number.NaN])(
    'ignores unused cache rates (%s) when caching is explicitly disabled',
    (rate) => {
      const disabled: PriceCandidate = {
        ...sol,
        model: model('disabled', {
          cost: { input: 2, output: 10, cacheRead: rate, cacheWrite: rate },
        }),
        cache: { mode: 'disabled' },
      };
      expect(priceHorizon(disabled, workload)?.upperUsd).toBeCloseTo(1.1, 10);
      expect(
        priceHorizon(
          { ...disabled, cache: { mode: 'explicit' }, retention: 'none' },
          workload,
        )?.laterUsd,
      ).toBeCloseTo(0.22, 10);
      expect(
        priceHorizon({ ...disabled, cache: { mode: 'automatic' } }, workload),
      ).toBeUndefined();
    },
  );

  it('does not infer cache behavior, effort or billing from a model name or retention', () => {
    const unknown = required(
      priceHorizon(
        {
          model: { ...sol.model, promptCache: { short: 300 } },
          thinking: 'high',
        },
        workload,
      ),
    );
    expect(unknown).toMatchObject({
      mode: 'unknown',
      billing: 'unknown',
      writePremiumUsd: undefined,
    });
    expect(unknown.lowerUsd).toBeCloseTo(5 * 0.03, 10);
    expect(unknown.upperUsd).toBeCloseTo(5 * 0.27, 10);
  });

  it.each([272_000, 272_001])(
    'uses the exact long-context tariff for %i combined prompt tokens, never including output in the threshold',
    (contextTokens) => {
      const price = required(
        priceHorizon(terra, {
          ...workload,
          contextTokens,
          prefixTokens: 200_000,
        }),
      );
      const multiplier = contextTokens > 272_000 ? 2 : 1;
      const output = contextTokens > 272_000 ? 0.015 : 0.01;
      expect(price.firstUsd).toBeCloseTo(
        ((contextTokens - 200_000 + 250_000) * multiplier) / 1e6 + output,
        10,
      );
      expect(price.laterUsd).toBeCloseTo(
        ((contextTokens - 200_000 + 10_000) * multiplier) / 1e6 + output,
        10,
      );
    },
  );

  it('does not turn an omitted tariff into a free route', () => {
    const missing = model('missing', { cost: { ...terra.model.cost } });
    Reflect.deleteProperty(missing, 'cost');
    expect(
      priceHorizon({ ...terra, model: missing }, workload),
    ).toBeUndefined();
  });

  it('keeps missing input, output and required write tariffs unknown, even when the last request read everything', () => {
    for (const field of ['input', 'output', 'cacheWrite']) {
      const unpriced = {
        ...sol,
        model: model('bad', { cost: { ...sol.model.cost, [field]: 0 } }),
      };
      expect(priceHorizon(unpriced, workload)).toBeUndefined();
      expect(priceSwitch(sol, unpriced, workload)).toBeUndefined();
      if (field === 'cacheWrite')
        expect(
          priceHorizon({ ...unpriced, cache: { mode: 'automatic' } }, workload)
            ?.firstUsd,
        ).toBeCloseTo(0.03, 10);
    }
  });

  it.each([
    { horizonRequests: 0 },
    { horizonRequests: 21 },
    { contextTokens: 0 },
    { prefixTokens: -1 },
    { outputTokens: 0.1 },
    { outputTokens: Number.MAX_SAFE_INTEGER },
  ])('rejects invalid or overflowing workload %o', (invalid) => {
    expect(priceHorizon(sol, { ...workload, ...invalid })).toBeUndefined();
  });
  it('rejects invalid estimates and overflowing catalog costs', () => {
    expect(
      priceHorizon({ ...sol, reuse: { readTokens: Infinity } }, workload),
    ).toBeUndefined();
    expect(
      priceHorizon(
        { ...sol, reuse: { readTokens: 1, laterHitRate: 1.1 } },
        workload,
      ),
    ).toBeUndefined();
    const huge = model('huge', {
      cost: {
        input: Number.MAX_VALUE,
        output: 1,
        cacheRead: 0.1,
        cacheWrite: 1,
      },
    });
    expect(
      priceHorizon(
        { ...sol, model: huge, cache: { mode: 'disabled' } },
        { ...workload, contextTokens: 1_000_000 },
      ),
    ).toBeUndefined();
  });
});

describe('priceSwitch', () => {
  it('Sol → Terra can cost more cold despite a cheaper steady state, and pays back immediately when warm', () => {
    const cold = required(priceSwitch(sol, terra, workload));
    expect(cold.stay.firstUsd).toBeCloseTo(0.03, 10);
    expect(cold.move.firstUsd).toBeCloseTo(0.135, 10);
    expect(cold.firstDeltaUsd).toBeCloseTo(0.105, 10);
    expect(cold.laterDeltaUsd).toBeCloseTo(-0.015, 10);
    expect(cold.horizonDeltaUsd).toBeCloseTo(0.045, 10);
    expect(cold.paybackRequests).toBe(7);
    expect(
      priceSwitch(sol, terra, { ...workload, outputTokens: 1999 })
        ?.paybackRequests,
    ).toBe(8);
    expect(cold.returnPenaltyUsd).toBeUndefined();
    const warm = required(
      priceSwitch(sol, { ...terra, reuse: { readTokens: 100_000 } }, workload),
    );
    expect(warm.horizonDeltaUsd).toBeCloseTo(-0.075, 10);
    expect(warm.paybackRequests).toBe(0);
    expect(priceSwitch(terra, sol, workload)?.paybackRequests).toBe(0);
    expect(
      priceSwitch({ ...terra, reuse: { readTokens: 100_000 } }, sol, workload)
        ?.paybackRequests,
    ).toBeUndefined();
  });

  it('compares an unknown incumbent at full reuse against target upper costs for payback', () => {
    const unknown = { ...sol, cache: undefined };
    const cold = required(priceSwitch(unknown, terra, workload));
    expect(cold.stay.lowerUsd).toBeCloseTo(0.15, 10);
    expect(cold.stay.upperUsd).toBeCloseTo(1.35, 10);
    expect(cold.firstDeltaUsd).toBeCloseTo(0.105, 10);
    expect(cold.laterDeltaUsd).toBeCloseTo(-0.015, 10);
    expect(cold.horizonDeltaUsd).toBeCloseTo(0.045, 10);
    expect(cold.paybackRequests).toBe(7);
    const both = required(
      priceSwitch(unknown, { ...terra, cache: undefined }, workload),
    );
    expect(both.horizonDeltaUsd).toBeCloseTo(0.525, 10);
    expect(both.paybackRequests).toBeUndefined();
    const missing = model('missing', {
      cost: { ...sol.model.cost, cacheRead: 0 },
    });
    expect(
      priceSwitch({ ...unknown, model: missing }, terra, workload),
    ).toBeUndefined();
  });

  it.each([
    [11, 0.1],
    [6, 0.02],
  ])(
    'keeps identical per-request bounds at break-even over %i requests',
    (horizonRequests, cacheRead) => {
      const cost = { ...sol.model.cost, cacheRead };
      const current = {
        ...sol,
        model: model('stay', { cost }),
        cache: undefined,
      };
      const target = { ...sol, model: model('move', { cost }) };
      const result = required(
        priceSwitch(current, target, { ...workload, horizonRequests }),
      );
      expect(result.firstDeltaUsd).toBe(0);
      expect(result.laterDeltaUsd).toBe(0);
      expect(result.horizonDeltaUsd).toBe(0);
      expect(result.paybackRequests).toBe(0);
    },
  );

  it('uses relative output only for comparable scales, including effort-only moves', () => {
    const current: PriceCandidate = {
      ...sol,
      effortCacheSharing: 'shared',
      outputScale: 2,
    };
    const move: PriceCandidate = {
      ...current,
      thinking: 'low',
      outputScale: 1,
      reuse: undefined,
    };
    const shared = required(priceSwitch(current, move, workload));
    expect(shared.move.outputTokens).toBe(1_000);
    expect(shared.move.firstUsd).toBeCloseTo(0.02, 10);
    expect(shared.firstDeltaUsd).toBeCloseTo(-0.01, 10);
    expect(
      priceSwitch(current, { ...move, outputScale: undefined }, workload)?.move
        .outputTokens,
    ).toBe(2_000);
    expect(
      priceSwitch(sol, { ...terra, outputScale: 1.5 }, workload)?.move
        .outputTokens,
    ).toBe(2_000);
    expect(
      priceSwitch({ ...sol, outputScale: 0 }, move, workload)?.move
        .outputTokens,
    ).toBe(2_000);
  });

  it('prices a single request plus the supported return loss, never the longer warm horizon', () => {
    const current = {
      ...sol,
      reuse: { readTokens: 100_000, returnLossTokens: 50_000 },
    };
    expect(priceShortSwitchDelta(current, terra, workload)).toBeCloseTo(
      0.225,
      10,
    );
    expect(priceShortSwitchDelta(sol, terra, workload)).toBeUndefined();
    expect(priceShortSwitchDelta(current, current, workload)).toBe(0);
    const knownZero = {
      ...current,
      reuse: { ...current.reuse, returnLossTokens: 0 },
    };
    expect(priceShortSwitchDelta(knownZero, terra, workload)).toBeCloseTo(
      0.105,
      10,
    );
    const disabled = { ...sol, retention: 'none' as const };
    expect(priceShortSwitchDelta(disabled, terra, workload)).toBe(
      required(priceSwitch(disabled, terra, workload)).firstDeltaUsd,
    );
  });

  it('only applies a supported incremental incumbent return loss once, independently of target writes', () => {
    const current = {
      ...sol,
      reuse: { readTokens: 100_000, returnLossTokens: 50_000 },
    };
    const off = required(priceSwitch(current, terra, workload, 'off'));
    const shadow = required(priceSwitch(current, terra, workload));
    const applied = required(priceSwitch(current, terra, workload, 'apply'));
    expect(off.returnPenaltyUsd).toBeUndefined();
    expect(shadow.appliedSwitchUsd).toBe(off.appliedSwitchUsd);
    expect(shadow.returnPenaltyUsd).toBeCloseTo(0.12, 10);
    expect(shadow.adjustedDeltaUsd).toBeCloseTo(0.165, 10);
    expect(applied.appliedSwitchUsd).toBeCloseTo(0.135 + 4 * 0.015 + 0.12, 10);
    expect(applied.horizonDeltaUsd).toBe(off.horizonDeltaUsd);
    expect(applied.move.writePremiumUsd).toBeCloseTo(0.12, 10);
    expect(
      priceSwitch(current, current, workload, 'apply')?.returnPenaltyUsd,
    ).toBeUndefined();
    const cold = {
      ...current,
      reuse: { readTokens: 0, returnLossTokens: 50_000 },
    };
    expect(
      priceSwitch(cold, terra, workload, 'apply')?.returnPenaltyUsd,
    ).toBeUndefined();
    const unknown = { ...current, cache: undefined };
    expect(
      priceSwitch(unknown, terra, workload, 'apply')?.returnPenaltyUsd,
    ).toBeUndefined();
  });
});
