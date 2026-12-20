import { describe, expect, it } from 'vitest';
import { required } from '../test/fixtures';
import type { RoutingDecision } from '../types';
import { reportLines } from './report';

const row: RoutingDecision = {
  profile: 'PRIVATE-profile',
  tier: 'medium',
  targetProvider: 'PRIVATE-provider',
  targetModelId: 'PRIVATE-model',
  targetLabel: 'PRIVATE-provider/PRIVATE-model',
  reasonCode: 'baseline',
  thinking: 'medium',
  timestamp: 1,
  generation: {
    transition: 'initial',
    contextTruncated: false,
    attempts: 1,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reportedCostUsd: 0.1,
    costSource: 'pi-usage-estimate',
  },
};

describe('shareable report', () => {
  it('reports no history without inventing zero cost', () => {
    const text = reportLines([], false).join('\n');
    expect(text).toContain('0 successful recorded replies');
    expect(text).toContain('Pi usage estimates, known subtotal: unknown');
    expect(text).toContain('collection off');
  });
  it('separates estimated and unspecified cost and counts partial coverage without leaking identities', () => {
    const unknown = {
      ...row,
      generation: { ...required(row.generation), reportedCostUsd: undefined },
    };
    const reported = {
      ...row,
      generation: {
        ...required(row.generation),
        costSource: undefined,
        reportedCostUsd: 0.2,
      },
    };
    const text = reportLines(
      [row, unknown, reported, { ...row, isGenerationFailed: true }],
      true,
    ).join('\n');
    expect(text).toContain('Pi usage estimates, known subtotal: $0.1000 · 1/3');
    expect(text).toContain(
      'Reported cost, source unspecified, known subtotal: $0.2000 · 1/3',
    );
    expect(text).toContain('Unpriced: 1/3');
    expect(text).not.toContain('PRIVATE');
    expect(text).toContain('0/0 comparable');
  });
  it('bounds retained replies and explains clear and successful-only subtotals', () => {
    const text = reportLines(
      Array.from({ length: 51 }, () => row),
      true,
    ).join('\n');
    expect(text).toContain('50 successful recorded replies');
    expect(text).toContain('$5.0000 · 50/50');
    expect(text).toContain('failed-only requests and advice excluded');
    expect(text).toContain('not earlier session entries or transcripts');
    expect(text).not.toContain('PRIVATE');
  });
  it('counts cheaper switches only when selection and workload are comparable', () => {
    const switched = {
      ...row,
      generation: {
        ...required(row.generation),
        transition: 'model-switch' as const,
        shadow: {
          previousModel: 'PRIVATE/previous',
          stayAllReadUsd: 1,
          stayAllNewUsd: 2,
          switchAllReadUsd: 1,
          switchAllNewUsd: 2,
        },
      },
      observation: {
        engine: 'auto' as const,
        reason: 'ranked' as const,
        selectedTier: 'medium' as const,
        selectionMatched: true,
        horizonDeltaUsd: -1,
      },
    };
    const positive = {
      ...switched,
      observation: { ...switched.observation, horizonDeltaUsd: 1 },
    };
    const truncated = {
      ...switched,
      generation: { ...switched.generation, contextTruncated: true },
    };
    const mismatch = {
      ...switched,
      generation: { ...switched.generation, modelMismatch: true },
    };
    const retry = {
      ...switched,
      generation: { ...switched.generation, attempts: 2 },
    };
    const text = reportLines(
      [switched, positive, truncated, mismatch, retry],
      true,
    ).join('\n');
    expect(text).toContain('1/2 comparable');
    expect(text).not.toContain('PRIVATE');
  });
});
