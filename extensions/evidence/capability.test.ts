import { describe, expect, it } from 'vitest';
import type { CapabilityEvidence } from '../types';
import {
  type CapabilityQuery,
  capabilityCoverage,
  relativeOutputScale,
  resolveCapability,
} from './capability';

const model = 'test/a';
const evidence: CapabilityEvidence = {
  score: { code: 1.5, docs: 2 },
  date: '2026-01-01',
  confidence: 0.7,
  source: 'local',
  outputScale: 1.25,
};
const query: CapabilityQuery = {
  model,
  thinking: 'high',
  activity: 'code',
  nowMs: Date.parse('2026-01-03T18:00:00Z'),
  metadata: {
    model,
    capability: { high: { code: 0 }, medium: 2.75 },
    evidence: { high: evidence },
  },
  bundled: {
    model,
    evidence: {
      high: { ...evidence, score: { default: 1 }, source: 'benchmark' },
    },
  },
};

const local = (patch: Partial<CapabilityEvidence>) =>
  resolveCapability({
    ...query,
    metadata: { model, evidence: { high: { ...evidence, ...patch } } },
    bundled: undefined,
  });

describe('resolveCapability', () => {
  it('resolves each sparse cell independently and counts coverage by provenance', () => {
    const declared = resolveCapability(query);
    const measured = resolveCapability({ ...query, activity: 'docs' });
    const bundled = resolveCapability({ ...query, activity: 'review' });
    const unknown = resolveCapability({ ...query, thinking: 'low' });
    expect(declared).toEqual({
      score: 0,
      matched: 'code',
      origin: 'declaration',
    });
    expect(measured).toEqual({
      score: 2,
      matched: 'docs',
      origin: 'private',
      source: 'local',
      date: '2026-01-01',
      confidence: 0.7,
      ageDays: 2,
      outputScale: 1.25,
    });
    expect(bundled).toMatchObject({
      score: 1,
      matched: 'default',
      origin: 'bundled',
      source: 'benchmark',
      ageDays: 2,
    });
    expect(unknown).toBeUndefined();
    expect(
      capabilityCoverage([declared, measured, bundled, unknown, unknown]),
    ).toEqual({ declaration: 1, private: 1, bundled: 1, unknown: 2 });
  });

  it('honors effort-wide and default declarations without guessing an activity', () => {
    expect(resolveCapability({ ...query, thinking: 'medium' })).toEqual({
      score: 2.75,
      matched: 'effort',
      origin: 'declaration',
    });
    const metadata = { model, capability: { high: { default: 2.25 } } };
    expect(
      resolveCapability({ ...query, metadata, activity: undefined }),
    ).toEqual({ score: 2.25, matched: 'default', origin: 'declaration' });
    expect(resolveCapability({ ...query, metadata })).toMatchObject({
      score: 2.25,
    });
    expect(
      resolveCapability({ ...query, activity: undefined, bundled: undefined }),
    ).toBeUndefined();
  });

  it('does not port ratings across canonical providers, efforts or unaudited bundles', () => {
    expect(resolveCapability({ ...query, model: 'other/a' })).toBeUndefined();
    expect(resolveCapability({ ...query, thinking: 'off' })).toBeUndefined();
    expect(
      resolveCapability({
        ...query,
        metadata: undefined,
        bundled: { model, evidence: { high: evidence } },
      }),
    ).toBeUndefined();
    expect(
      resolveCapability({ ...query, metadata: undefined, nowMs: Number.NaN }),
    ).toBeUndefined();
  });

  it('uses the observation instant, including its offset, when computing age', () => {
    const date = '2026-01-03T02:00:00+08:00';
    expect(local({ date })).toMatchObject({ date, ageDays: 1 });
    expect(local({ date: '2026-01-03T18:00:00.000Z' })).toMatchObject({
      ageDays: 0,
    });
  });

  it.each<Partial<CapabilityEvidence>>([
    { date: '2026-01-03T12:01:00-06:00' },
    { date: '2026-01-01T00:00' },
    { date: '2025-02-29T02:00:00+08:00' },
    { score: 3.01 },
    { score: { code: -1 } },
    { score: Number.NaN },
    { confidence: 1.1 },
    { confidence: Number.NaN },
    { date: '2026-02-30' },
    { date: 'bad' },
    { date: '2026-01-04' },
  ])('ignores unusable evidence %o', (patch) => {
    expect(local(patch)).toBeUndefined();
  });
});

it('scales output only within the same comparable dated evidence series', () => {
  const observed = local({});
  expect(relativeOutputScale(observed, local({ outputScale: 2.5 }))).toBe(2);
  for (const target of [
    undefined,
    local({ outputScale: 0 }),
    local({ outputScale: Number.NaN }),
    local({ date: '2026-01-02' }),
    local({ source: 'user' }),
    resolveCapability(query),
  ]) {
    expect(relativeOutputScale(observed, target)).toBeUndefined();
    expect(relativeOutputScale(target, observed)).toBeUndefined();
  }
  const bundled = resolveCapability({ ...query, metadata: undefined });
  expect(
    relativeOutputScale(local({ source: 'benchmark' }), bundled),
  ).toBeUndefined();
  expect(
    relativeOutputScale(local({ outputScale: Number.MIN_VALUE }), observed),
  ).toBeUndefined();
});
