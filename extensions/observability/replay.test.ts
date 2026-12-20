import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type EngineInput, selectEngineRoute } from '../engine/selection';
import type { EngineSnapshot } from '../engine/snapshot';
import { routerReplay } from './replay';

const scope = 'PRIVATE-owner:branch:task';
const low = {
  id: 'PRIVATE-low',
  primaryId: 'PRIVATE-A',
  tier: 'low',
  score: 1,
  billing: 'unknown',
  horizonUpperUsd: 0,
} as const;
const medium = {
  id: 'PRIVATE-medium',
  primaryId: 'PRIVATE-B',
  tier: 'medium',
  score: 2,
  billing: 'credits',
  horizonUpperUsd: 1,
  coldFirstUsd: 0.2,
  autoUse: { cost: 'excluded', balanced: 'normal' },
} as const;
const high = {
  id: 'PRIVATE-high',
  primaryId: 'PRIVATE-C',
  tier: 'high',
  score: 3,
  billing: 'credits',
  horizonUpperUsd: 2,
} as const;
const input: EngineInput = {
  engine: 'auto',
  mode: 'balanced',
  candidates: [low, medium, high],
  tableId: medium.id,
  incumbentId: low.id,
  continuing: true,
  scope,
  dwellRequests: 4,
  policy: {
    strongAdviceConfidence: 0.9,
    costSensitivity: 0.3,
    horizonRequests: 9,
  },
  advice: {
    sequence: 12345,
    tier: 'medium',
    semanticProgress: false,
    routeProbability: 0.95,
  },
};
const ballot = {
  incumbentId: low.id,
  targetId: medium.id,
  count: 1,
  direction: 'up',
} as const;
const votes = { scope, sequence: 12344, auto: ballot, table: ballot };
const snapshot = (patch: Partial<EngineInput> = {}): EngineSnapshot => {
  const facts = structuredClone({ ...input, ...patch });
  return {
    input: facts,
    result: selectEngineRoute(facts),
    routes: [
      {
        id: medium.id,
        pair: { model: 'PRIVATE/model', tier: 'medium', thinking: 'high' },
      },
    ],
  };
};
const encoded = (patch?: Partial<EngineInput>) => {
  const recorder = routerReplay.createRecorder();
  expect(recorder.record(snapshot(patch))).toBe(true);
  return recorder.encode();
};

describe('routerReplay capture', () => {
  it('projects only detached selector facts, rekeys every reference and ignores raw provider/config data', () => {
    const recorder = routerReplay.createRecorder();
    const stamp = snapshot({ votes });
    for (const item of [
      stamp.input,
      stamp.input.policy,
      stamp.input.votes?.auto,
      stamp.input.advice,
      stamp.input.candidates[1],
      stamp.input.candidates[1]?.autoUse,
    ]) {
      if (item)
        Object.assign(item, {
          user: 'PRIVATE prompt',
          secret: 'PRIVATE-key',
          toJSON: () => 'PRIVATE',
        });
    }
    expect(
      recorder.record(stamp, {
        isFallback: true,
        switchCost: {
          reason: 'cost-held',
          horizonRequests: 5,
          confidenceOverride: false,
        },
        generation: {
          reportedModel: 'PRIVATE-report',
          modelMismatch: true,
          contextTruncated: true,
          transition: 'initial',
          attempts: 2,
          inputTokens: 444444,
          outputTokens: 77,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      }),
    ).toBe(true);
    const before = recorder.encode();
    expect(before).not.toMatch(
      /PRIVATE|scope|12345|12344|costSensitivity|horizonRequests|444444|model"/u,
    );
    expect(routerReplay.parse(before).captures[0]).toMatchObject({
      selectedId: 'c1',
      input: {
        tableId: 'c1',
        incumbentId: 'c0',
        advice: { sequence: 1 },
        votes: {
          sequence: 0,
          auto: { incumbentId: 'c0', targetId: 'c1' },
          table: { targetId: 'c1' },
        },
      },
    });
    expect(routerReplay.compare(before).steps[0]).toMatchObject({
      matchesRecorded: true,
      unknown: { outcome: false },
      interventions: {
        tableCostHeld: true,
        fallback: true,
        modelMismatch: true,
        contextTruncated: true,
      },
    });
    Object.assign(stamp.input.candidates[1] ?? {}, { id: 'PRIVATE-mutated' });
    Object.assign(stamp.input.policy ?? {}, { upgradeVotes: 99 });
    expect(recorder.encode()).toBe(before);
  });

  it('reads a legacy v1 capture without adaptive facts', () => {
    const trace = JSON.stringify({
      version: 1,
      truncated: false,
      captures: [
        {
          selectedId: 'c0',
          input: {
            engine: 'table',
            mode: 'balanced',
            tableId: 'c0',
            continuing: false,
            dwellRequests: 0,
            candidates: [{ id: 'c0', primaryId: 'p0', tier: 'medium' }],
          },
        },
      ],
    });
    expect(routerReplay.compare(trace).steps[0]).toMatchObject({
      matchesRecorded: true,
      baseline: { servedId: 'c0' },
    });
  });

  it('rekeys physical equality per capture, preserving distinct efforts and rejecting external identities', () => {
    const recorder = routerReplay.createRecorder();
    const facts = [
      { ...low, modelId: 'PRIVATE/home', effort: 'low' as const },
      { ...medium, modelId: 'PRIVATE/home', effort: 'medium' as const },
      {
        ...high,
        modelId: 'PRIVATE/away',
        effort: 'high' as const,
        horizonUpperUsd: 0.5,
      },
    ];
    const choices = {
      advice: { sequence: 2, tier: 'medium', topChoiceConfidence: 0.8 },
      policy: { upgradeVotes: 1 },
      tableId: high.id,
    } satisfies Partial<EngineInput>;
    expect(recorder.record(snapshot({ ...choices, candidates: facts }))).toBe(
      true,
    );
    expect(
      recorder.record(snapshot({ ...choices, candidates: facts.toReversed() })),
    ).toBe(true);
    const trace = recorder.encode();
    expect(trace).not.toContain('PRIVATE');
    const rows = routerReplay.parse(trace).captures;
    expect(rows.map((r) => r.input.candidates.map((c) => c.modelId))).toEqual([
      ['m0', 'm0', 'm1'],
      ['m0', 'm1', 'm1'],
    ]);
    expect(rows.map((r) => r.input.candidates.map((c) => c.effort))).toEqual([
      ['low', 'medium', 'high'],
      ['high', 'medium', 'low'],
    ]);
    expect(
      routerReplay
        .compare(trace)
        .steps.map((step) => [step.matchesRecorded, step.baseline.servedTier]),
    ).toEqual([
      [true, 'medium'],
      [true, 'medium'],
    ]);
    expect(() =>
      routerReplay.parse(
        trace.replace('"modelId":"m0"', '"modelId":"outside"'),
      ),
    ).toThrow(/^Invalid or oversized router replay\.$/u);
  });

  it('uses local ordinals for each matrix and preserves shared primary identity', () => {
    const recorder = routerReplay.createRecorder();
    const shared = { ...medium, primaryId: low.primaryId };
    recorder.record(snapshot({ candidates: [low, shared] }));
    recorder.record(snapshot({ candidates: [shared, low] }));
    const rows = routerReplay.parse(recorder.encode()).captures;
    expect(rows.map((r) => r.selectedId)).toEqual(['c1', 'c0']);
    expect(rows.map((r) => r.input.candidates.map((c) => c.primaryId))).toEqual(
      [
        ['p0', 'p0'],
        ['p0', 'p0'],
      ],
    );
    expect(
      routerReplay
        .compare(recorder.encode())
        .steps.every((s) => s.matchesRecorded && !s.baseline.held),
    ).toBe(true);
  });

  it('rekeys a separate incumbent, counts missing evidence and rejects inconsistent source references', () => {
    const fallback = {
      id: 'PRIVATE-fallback',
      primaryId: 'PRIVATE-actual',
      tier: low.tier,
      autoUse: { quality: 'excluded' as const },
      secret: 'PRIVATE',
    };
    const text = encoded({
      fallbackIncumbent: fallback,
      incumbentId: fallback.id,
    });
    expect(text).not.toContain('PRIVATE');
    expect(
      routerReplay.compare(text, { mode: 'quality' }).steps[0],
    ).toMatchObject({
      matchesRecorded: true,
      baseline: { servedId: 'c3', servedTier: 'low', reason: 'votes' },
      alternative: { servedId: 'c2', reason: 'ranked' },
      unknown: { scores: 1, prices: 1, coldPrices: 3, deltas: 4, billing: 2 },
    });
    const doc = routerReplay.parse(text);
    const row = doc.captures[0];
    if (!row) throw new Error('missing fixture');
    const { fallbackIncumbent } = row.input;
    expect(fallbackIncumbent).toMatchObject({ id: 'c3', primaryId: 'p3' });
    const tableOnly = {
      continuing: false,
      tableId: 'c3',
      incumbentId: undefined,
      dwellRequests: 0,
    };
    for (const patch of [
      { fallbackIncumbent: undefined },
      { continuing: false },
      { ...tableOnly, incumbentId: 'c3' },
      { ...tableOnly, votes: { sequence: 0 } },
      { ...tableOnly, dwellRequests: 1 },
      { ...tableOnly, tableId: 'c0' },
      { incumbentId: 'c1' },
      {
        incumbentId: 'c1',
        fallbackIncumbent: { ...fallbackIncumbent, id: 'c1' },
      },
      {
        incumbentId: 'c4',
        fallbackIncumbent: { ...fallbackIncumbent, id: 'c4' },
      },
      ...[
        { cell: 'ops' },
        { primaryId: 'p0' },
        { primaryId: 'p4' },
        { primaryId: '' },
        { secret: 'PRIVATE' },
        { activityEligible: true },
        { activityEligible: 1 },
      ].map((invalid) => ({
        fallbackIncumbent: { ...fallbackIncumbent, ...invalid },
      })),
    ]) {
      const altered = { ...row, input: { ...row.input, ...patch } };
      expect(() =>
        routerReplay.parse(JSON.stringify({ ...doc, captures: [altered] })),
      ).toThrow(/Invalid/);
    }
  });

  it('does not retain missing, failed, review-only or malformed snapshots', () => {
    const recorder = routerReplay.createRecorder();
    const valid = snapshot();
    expect(recorder.record(undefined)).toBe(false);
    expect(recorder.record(valid, { reviewOnly: true })).toBe(false);
    expect(recorder.record(valid, { isGenerationFailed: true })).toBe(false);
    expect(
      recorder.record({
        ...valid,
        result: { engine: 'auto', reason: 'activity' },
      }),
    ).toBe(false);
    for (const patch of [
      { candidates: [] },
      { candidates: Array(33).fill(low) },
      { candidates: [medium, medium] },
      { candidates: [low, medium, { ...high, tier: 'low' }] },
      { candidates: [low, { ...medium, primaryId: '' }] },
      { candidates: [low, { ...medium, autoUse: { cost: 'PRIVATE' } }] },
      { candidates: [low, { ...medium, score: NaN }] },
      { candidates: [null] },
      { tableId: 'PRIVATE-unknown' },
      { scope: '' },
      { dwellRequests: -1 },
      { mode: 'PRIVATE' },
      { advice: { tier: 'PRIVATE', sequence: 1 } },
      { advice: { tier: 'low', sequence: 1.1 } },
      { votes: { ...votes, sequence: -1 } },
      { policy: { minDwellRequests: 1001 } },
      { coldCreditCapUsd: Infinity },
    ]) {
      const malformed = snapshot();
      Object.assign(malformed.input, patch);
      expect(recorder.record(malformed)).toBe(false);
    }
    expect(recorder.size).toBe(0);
    expect(() => recorder.encode()).toThrow(/Invalid/u);
  });

  it('evicts the oldest successful captures, resets truncation and isolates branch instances', () => {
    const recorder = routerReplay.createRecorder();
    const other = routerReplay.createRecorder();
    const stamp = snapshot();
    for (let i = 0; i < 5000; ++i) {
      stamp.input.dwellRequests = i;
      if (!recorder.record(stamp)) throw new Error('Capture failed');
    }
    expect(other.size).toBe(0);
    expect(recorder.size).toBe(128);
    const { captures, truncated } = routerReplay.parse(recorder.encode());
    expect(truncated).toBe(true);
    expect(captures[0]?.input.dwellRequests).toBe(5000 - 128);
    expect(captures.at(-1)?.input.dwellRequests).toBe(4999);
    recorder.reset();
    expect(recorder.size).toBe(0);
    recorder.record(snapshot());
    expect(routerReplay.parse(recorder.encode())).toMatchObject({
      truncated: false,
      captures: [{ input: { dwellRequests: 4 } }],
    });
  });
});

describe('routerReplay production one-step comparison', () => {
  it('reports baseline and Shadow holds after gates without advancing alternative history', () => {
    const recorder = routerReplay.createRecorder();
    recorder.record(snapshot());
    recorder.record(snapshot());
    const trace = recorder.encode();
    const report = routerReplay.compare(trace, { engine: 'shadow' });
    expect(report).toStrictEqual(
      routerReplay.compare(trace, { engine: 'shadow' }),
    );
    expect(report.comparison).toContain('baseline-conditioned');
    expect(report.limits).toContain('Not a simulated history');
    const held = {
      proposedId: 'c1',
      servedId: 'c0',
      reason: 'votes',
      held: true,
    };
    for (const step of report.steps) {
      expect(step).toMatchObject({
        matchesRecorded: true,
        baseline: held,
        alternative: {
          engine: 'shadow',
          servedId: 'c1',
          reason: 'table',
          shadow: held,
        },
      });
    }
    expect(
      routerReplay.compare(trace, { mode: 'quality' }).steps[0]?.alternative,
    ).toMatchObject({ servedId: 'c2', held: false });
    expect(
      routerReplay.compare(trace, { policy: { upgradeVotes: 1 } }).steps[0]
        ?.alternative,
    ).toMatchObject({ servedId: 'c1', held: false });
    expect(
      routerReplay.compare(trace, {
        mode: 'cost',
        policy: { stability: false },
      }).steps[0]?.alternative.servedId,
    ).toBe('c2');
  });

  it('keeps a fresh default Table decision and replays signed payback, dwell and progress gates', () => {
    const fresh = encoded({
      engine: undefined,
      continuing: false,
      incumbentId: undefined,
      policy: undefined,
      votes,
    });
    expect(routerReplay.parse(fresh).captures[0]?.input.votes).toBeUndefined();
    expect(routerReplay.compare(fresh).steps[0]?.baseline).toMatchObject({
      engine: 'table',
      servedTier: 'medium',
    });
    const down = encoded({
      incumbentId: high.id,
      candidates: [low, { ...medium, horizonDeltaUsd: -0.1 }, high],
      advice: {
        sequence: 2,
        tier: 'medium',
        semanticProgress: true,
        routeProbability: 0.9,
      },
      policy: { downgradeVotes: 1 },
    });
    expect(
      routerReplay.compare(down, { policy: { minDwellRequests: 4 } }).steps[0],
    ).toMatchObject({
      matchesRecorded: true,
      baseline: {
        reason: 'dwell',
        held: true,
        servedTier: 'high',
        proposedTier: 'medium',
      },
      alternative: { reason: 'ranked', servedTier: 'medium', held: false },
    });
    const stalled = encoded({ incumbentId: high.id });
    expect(routerReplay.compare(stalled).steps[0]?.baseline.reason).toBe(
      'progress',
    );
  });

  it('preserves sequence staleness but never resurrects ballots outside the current scope or matrix', () => {
    for (const prior of [
      { ...votes, scope: 'PRIVATE-other' },
      { ...votes, auto: { ...ballot, targetId: 'PRIVATE-absent' } },
      { ...votes, auto: { ...ballot, incumbentId: high.id } },
    ]) {
      const trace = encoded({ votes: prior });
      expect(trace).not.toContain('PRIVATE');
      expect(routerReplay.compare(trace).steps[0]?.baseline.reason).toBe(
        'votes',
      );
    }
    const trace = encoded({ votes: { ...votes, sequence: 12345 } });
    expect(routerReplay.compare(trace).steps[0]).toMatchObject({
      matchesRecorded: true,
      baseline: { reason: 'stale' },
    });
  });

  it('reports intervened, unavailable and unknown facts without turning missing costs into zeros', () => {
    const trace = encoded({
      engine: 'table',
      advice: undefined,
      bypass: 'control',
      candidates: [
        low,
        medium,
        { ...high, score: undefined, horizonUpperUsd: undefined },
      ],
    });
    expect(
      routerReplay.compare(trace, { engine: 'auto', coldCreditCapUsd: 0 })
        .steps[0],
    ).toMatchObject({
      baseline: { reason: 'bypass' },
      interventions: { bypass: 'control' },
      alternative: {
        reason: 'cold-credit-cap',
        held: false,
        servedId: undefined,
      },
      unknown: {
        outcome: true,
        advice: true,
        prices: 1,
        scores: 1,
        deltas: 3,
        billing: 1,
      },
    });
    const drift = trace.replace('"selectedId":"c1"', '"selectedId":"c2"');
    expect(routerReplay.compare(drift).steps[0]?.matchesRecorded).toBe(false);
  });
});

describe('routerReplay closed format', () => {
  it('rejects oversized or truncated JSON, values outside the schema, injected keys and dangling IDs', () => {
    const text = encoded({ votes });
    const doc = routerReplay.parse(text);
    const row = doc.captures[0];
    if (!row) throw new Error('missing fixture');
    const change = (patch: Record<string, unknown>) =>
      JSON.stringify({
        ...doc,
        captures: [{ ...row, input: { ...row.input, ...patch } }],
      });
    for (const rejected of [
      'PRIVATE',
      text.slice(0, -1),
      '[]',
      'null',
      `${text}${' '.repeat(routerReplay.maxBytes)}`,
      JSON.stringify({ ...doc, version: 2 }),
      JSON.stringify({ ...doc, captures: [] }),
      JSON.stringify({ ...doc, captures: Array(129).fill(row) }),
      text.replace('{', '{"__proto__":{},'),
      text.replace('"input":{', '"input":{"scope":"PRIVATE",'),
      text.replace('"selectedId":"c1"', '"selectedId":"c9"'),
      text.replace('"primaryId":"p0"', '"primaryId":"PRIVATE"'),
      text.replace('"id":"c1"', '"id":"c0"'),
      text.replace('"tier":"low"', '"tier":"medium"'),
      text.replace('"score":1', '"score":1e400'),
      text.replace('"autoUse":{', '"autoUse":{"extra":1,'),
      text.replace('"targetId":"c1"', '"targetId":"c9"'),
      text.replace('"count":1', '"count":101'),
      change({ tableId: 'c99' }),
      change({ incumbentId: 'c9' }),
      change({ continuing: false }),
      change({ candidates: Array(33).fill(row.input.candidates[0]) }),
      change({ votes: { scope: 'PRIVATE', sequence: 0 } }),
      change({ policy: { stability: 1 } }),
      change({ advice: { sequence: 1, tier: 'low', routeProbability: 1.1 } }),
      change({ bypass: 'PRIVATE' }),
    ])
      expect(() => routerReplay.parse(rejected)).toThrow(
        /^Invalid or oversized router replay\.$/u,
      );
  });

  it('does not accept arbitrary configuration, repricing or unsafe movement settings', () => {
    const text = encoded();
    for (const override of [
      null,
      [],
      { mode: 'high' },
      { engine: 'PRIVATE' },
      { coldCreditCapUsd: -1 },
      { scope: 'PRIVATE' },
      { policy: { horizonRequests: 1 } },
      { policy: { upgradeVotes: 0 } },
      { policy: { minDwellRequests: 1.5 } },
      { policy: { strongAdviceConfidence: Infinity } },
    ])
      expect(() => routerReplay.compare(text, override)).toThrow(
        /Invalid router replay override/u,
      );
  });
});

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'router-replay-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe('explicit export and offline CLI', () => {
  it('only creates a private new file and never follows or replaces symlinks', () => {
    const recorder = routerReplay.createRecorder();
    const dir = temp();
    const path = join(dir, 'PRIVATE.json');
    const link = join(dir, 'link');
    expect(() => recorder.export(path)).toThrow(/No router replay/u);
    recorder.record(snapshot());
    expect(existsSync(path)).toBe(false);
    symlinkSync(path, link);
    expect(() => recorder.export(link)).toThrow(/export failed/u);
    expect(existsSync(path)).toBe(false);
    expect(recorder.export(path)).toBe(1);
    const saved = readFileSync(path, 'utf8');
    expect(saved).toBe(recorder.encode());
    expect(statSync(path).mode & 0o777).toBe(0o600);
    recorder.record(snapshot());
    expect(() => recorder.export(path)).toThrow(
      /^Router replay export failed\. Choose a new file in a writable directory\.$/u,
    );
    expect(() => recorder.export(link)).toThrow(/export failed/u);
    expect(readFileSync(path, 'utf8')).toBe(saved);
  });

  it('compares a local file without exposing CLI input on invalid or oversized files', () => {
    const path = join(temp(), 'PRIVATE.json');
    const run = (override: string) =>
      spawnSync(
        process.execPath,
        ['docs/testing/router-replay.mjs', path, override],
        { encoding: 'utf8' },
      );
    const text = encoded();
    writeFileSync(path, text);
    const result = run('{"mode":"quality"}');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(
      JSON.parse(
        JSON.stringify(routerReplay.compare(text, { mode: 'quality' })),
      ),
    );
    expect(run('{"policy":{"invalid":"PRIVATE"}}').status).toBe(1);
    writeFileSync(path, 'PRIVATE'.repeat(300000));
    const failure = run('{}');
    expect(failure.status).toBe(1);
    expect(failure.stderr).not.toContain('PRIVATE');
    expect(failure.stdout).toBe('');
  });
});
