import { describe, expect, it } from 'vitest';
import { normalizeConfig } from './config';
import { modelMetadata } from './model-metadata';
import type { ModelDefinition } from './types';

const model = 'test/provider/model';
const observation = {
  score: { default: 0, code: 3, review: 1.5 },
  source: 'local',
  date: '2024-02-29',
  confidence: 0,
  outputScale: 100,
} as const;
const normalize = (fields: Record<string, unknown>) =>
  normalizeConfig({ models: { worker: { model, ...fields } } });

describe('model metadata validation', () => {
  it('keeps exact effort, activity, provenance, zero scores and explicit unknowns', () => {
    const metadata = {
      model,
      requiresOwnHistory: false,
      billing: 'unknown',
      cache: { mode: 'explicit', lifetimeMs: 1, lookbackRequests: 0 },
      autoUse: {
        cost: 'excluded',
        balanced: 'recovery-only',
        quality: 'normal',
      },
      capability: {
        off: 0,
        minimal: 0.25,
        low: { default: 1, ops: 0 },
        medium: 2,
        high: 2.5,
        xhigh: 2.75,
        max: 3,
      },
      evidence: {
        off: observation,
        high: {
          score: 3,
          source: 'user',
          date: '2024-02-29T23:59:59.999Z',
          confidence: 1,
        },
        max: {
          ...observation,
          source: 'benchmark',
          date: '2024-02-29T23:59:59+01:00',
          outputScale: 0.001,
        },
      },
    };
    const { config, warnings } = normalize(metadata);
    expect(warnings).toEqual([]);
    expect(modelMetadata(config, model)).toMatchObject(metadata);
    expect(modelMetadata(config, 'worker')).toMatchObject(metadata);
  });

  it.each(['disabled', 'unknown', 'automatic'])(
    'accepts bounded %s cache metadata',
    (mode) => {
      const cache = {
        mode,
        lifetimeMs: 365 * 86_400_000,
        lookbackRequests: 10_000,
      };
      const { config, warnings } = normalize({ cache });
      expect(config.models?.worker?.cache).toEqual(cache);
      expect(warnings).toEqual([]);
    },
  );

  it.each([
    { mode: 'PRIVATE_VALUE' },
    { mode: 'explicit', PRIVATE_VALUE: true },
    { mode: 'explicit', lifetimeMs: 0 },
    { mode: 'explicit', lifetimeMs: 365 * 86_400_000 + 1 },
    { mode: 'explicit', lifetimeMs: 1.1 },
    { mode: 'automatic', lifetimeMs: Infinity },
    { mode: 'automatic', lookbackRequests: -1 },
    { mode: 'automatic', lookbackRequests: 10_001 },
    { mode: 'automatic', lookbackRequests: 0.5 },
    { mode: 'disabled', lookbackRequests: Number.NaN },
    { lifetimeMs: 1 },
    null,
  ])('rejects malformed cache declarations: %j', (cache) => {
    const { config, warnings } = normalize({ cache });
    expect(config.models?.worker).not.toHaveProperty('cache');
    expect(warnings).toEqual(['Ignored invalid model cache policy.']);
  });

  it.each([
    { date: '2023-02-29' },
    { date: '2024-04-31T00:00:00Z' },
    { date: '2024-13-01' },
    { date: '2024-01-01T24:00:00Z' },
    { date: '2024-01-01T12:00:00' },
    { date: '2024-01-01T12:00:00+03:60' },
    { date: '12/09/2024' },
    { date: 100 },
    { source: 'PRIVATE_VALUE' },
    { confidence: -0.1 },
    { confidence: 1.01 },
    { confidence: Infinity },
    { outputScale: 0 },
    { outputScale: 101 },
    { outputScale: Number.NaN },
    { PRIVATE_VALUE: 1 },
    { score: '3' },
    { score: {} },
    { score: { code: 3, produce: 2 } },
  ])(
    'rejects a malformed evidence entry without losing another effort: %j',
    (patch) => {
      const { config, warnings } = normalize({
        evidence: { off: observation, high: { ...observation, ...patch } },
      });
      expect(config.models?.worker?.evidence).toStrictEqual({
        off: observation,
      });
      expect(warnings).toEqual(['Ignored invalid model evidence entries.']);
    },
  );

  it.each([
    -0.1,
    3.1,
    Infinity,
    Number.NaN,
    '1',
    [],
    {},
    { default: -1 },
    { code: 4 },
    { PRIVATE_VALUE: 0 },
  ])('rejects invalid capability scores: %j', (score) => {
    const { config, warnings } = normalize({
      capability: { low: score, medium: 0 },
    });
    expect(config.models?.worker?.capability).toStrictEqual({ medium: 0 });
    expect(warnings).toEqual(['Ignored invalid model capability entries.']);
  });

  it('ignores unknown keys and malformed siblings, not explicit restrictions', () => {
    const { config, warnings } = normalize({
      requiresOwnHistory: true,
      billing: 'credits',
      PRIVATE_VALUE: 'untrusted',
      autoUse: { cost: 'excluded', other: 'normal', quality: 'PRIVATE_VALUE' },
      capability: { HIGH: 3, default: 2, ['__proto__']: 3 },
      evidence: { 'low ': observation, constructor: observation },
    });
    expect(config.models?.worker).toMatchObject({
      requiresOwnHistory: true,
      billing: 'credits',
    });
    expect(config.models?.worker?.autoUse).toStrictEqual({ cost: 'excluded' });
    expect(config.models?.worker).not.toHaveProperty('capability');
    expect(config.models?.worker).not.toHaveProperty('evidence');
    expect(warnings).toHaveLength(4);
    expect(JSON.stringify({ config, warnings })).not.toContain('PRIVATE_VALUE');
  });

  it('never coerces model metadata or infers defaults from identity', () => {
    const { config, warnings } = normalize({
      requiresOwnHistory: 'false',
      billing: 'free',
      capability: [],
      evidence: null,
      autoUse: 'normal',
    });
    expect(config.models?.worker).toEqual({ model });
    expect(warnings).toHaveLength(5);
    expect(modelMetadata({ profiles: {} }, model)).toBeUndefined();
    expect(modelMetadata(config, 'other/provider/model')).toBeUndefined();
    expect(modelMetadata(config, 'constructor')).toBeUndefined();
  });
});

describe('exact physical identity', () => {
  it('does not resolve a canonical-looking alias twice, even without a matching declaration', () => {
    const { config } = normalizeConfig({
      models: {
        primary: { model, requiresOwnHistory: true },
        [model]: { model: 'other/model', requiresOwnHistory: false },
        'unknown/model': { model, requiresOwnHistory: true },
      },
    });
    expect(modelMetadata(config, model)?.requiresOwnHistory).toBe(true);
    expect(modelMetadata(config, 'other/model')?.requiresOwnHistory).toBe(
      false,
    );
    expect(modelMetadata(config, 'unknown/model')).toBeUndefined();
  });

  const restrictive: ModelDefinition = {
    model,
    requiresOwnHistory: true,
    billing: 'credits',
    thinkingLevels: ['low'],
    autoUse: { cost: 'excluded', balanced: 'recovery-only' },
    effortCacheSharing: 'separate',
    cache: { mode: 'disabled' },
    capability: { off: 0, high: 1 },
    evidence: { low: observation },
    quotaGroup: 'PRIVATE_VALUE',
  };
  const permissive: ModelDefinition = {
    model,
    requiresOwnHistory: false,
    billing: 'plan',
    thinkingLevels: ['high'],
    autoUse: { cost: 'recovery-only', balanced: 'normal', quality: 'normal' },
    effortCacheSharing: 'shared',
    cache: { mode: 'automatic' },
    capability: { max: 3, high: 3 },
    evidence: { low: { ...observation, confidence: 1 } },
    quotaGroup: 'other',
  };
  it.each([false, true])(
    'resolves conflicts conservatively across aliases and canonical references (reverse: %s)',
    (reverse) => {
      const models = reverse
        ? { permissive, restrictive }
        : { restrictive, permissive };
      const { config, warnings } = normalizeConfig({
        models,
        profiles: {
          work: { medium: { model, fallbacks: ['permissive', 'restrictive'] } },
        },
      });
      const safe = {
        model,
        requiresOwnHistory: true,
        billing: 'credits',
        autoUse: {
          cost: 'excluded',
          balanced: 'recovery-only',
          quality: 'normal',
        },
        capability: { off: 0, max: 3 },
      };
      for (const ref of [model, 'restrictive', 'permissive']) {
        expect(modelMetadata(config, ref)).toEqual(safe);
        expect(modelMetadata({ profiles: {}, models }, ref)).toEqual(safe);
      }
      expect(config.models?.restrictive?.quotaGroup).toBe(
        restrictive.quotaGroup,
      );
      expect(config.models?.permissive?.quotaGroup).toBe(permissive.quotaGroup);
      expect(config.profiles.work?.medium?.thinkingLevels).toBeUndefined();
      expect(config.profiles.work?.medium?.resolvedFallbacks).toEqual([
        {
          ...safe,
          thinkingLevels: ['high'],
          quotaGroup: permissive.quotaGroup,
        },
        {
          ...safe,
          thinkingLevels: ['low'],
          quotaGroup: restrictive.quotaGroup,
        },
      ]);
      expect(warnings).toHaveLength(1);
      expect(warnings.join()).not.toContain('PRIVATE_VALUE');
    },
  );

  it('merges sparse, compatible cache bounds and scores for the same effort', () => {
    const { config, warnings } = normalizeConfig({
      models: {
        left: {
          model,
          cache: { mode: 'explicit', lifetimeMs: 10 },
          capability: { low: { ops: 0 } },
        },
        right: {
          model,
          cache: { mode: 'explicit', lookbackRequests: 0 },
          capability: { low: { code: 1 } },
        },
      },
    });
    expect(warnings).toEqual([]);
    expect(modelMetadata(config, model)).toMatchObject({
      cache: { mode: 'explicit', lifetimeMs: 10, lookbackRequests: 0 },
      capability: { low: { ops: 0, code: 1 } },
    });
  });

  it('distinguishes omission from explicit unknown without granting sharing or billing preference', () => {
    const declared = {
      model,
      billing: 'plan',
      effortCacheSharing: 'shared',
      quotaGroup: 'group',
      evidence: { high: observation },
    };
    const { config, warnings } = normalizeConfig({
      models: { declared, omitted: { model } },
    });
    expect(modelMetadata(config, 'omitted')).toMatchObject(declared);
    expect(warnings).toEqual([]);
    const conflict = normalizeConfig({
      models: {
        declared,
        other: { model, billing: 'unknown', effortCacheSharing: 'unknown' },
      },
    });
    expect(conflict.warnings).toHaveLength(1);
    expect(modelMetadata(conflict.config, model)?.billing).toBe('unknown');
    expect(modelMetadata(conflict.config, model)?.effortCacheSharing).not.toBe(
      'shared',
    );
  });
});
