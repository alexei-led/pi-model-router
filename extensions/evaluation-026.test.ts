import { readdirSync, readFileSync } from 'node:fs';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { afterEach, describe, expect, it, vi } from 'vitest';
import auto from '../docs/examples/router-026/auto-balanced.json';
import demo from '../docs/examples/router-026/classifiers.json';
import { offline } from '../docs/examples/router-026/cli';
import { corpus, scriptedAnswers } from '../docs/examples/router-026/corpus';
import deepseek from '../docs/examples/router-026/deepseek.json';
import {
  convertEvidence,
  evidenceCoverage,
} from '../docs/examples/router-026/evidence';
import isolated from '../docs/examples/router-026/kimi.json';
import {
  probeClassifier,
  replayClassifier,
} from '../docs/examples/router-026/probe';
import sample from '../docs/testing/evaluation-026/sample.json';
import { normalizeConfig } from './config';
import { isObjectRecord, parseCanonicalModelRef } from './domain';
import { buildRouteMatrix, selectBaselinePlan } from './routing';
import { consume, message, required } from './test/fixtures';
import { classifierResponse, setup } from './test/provider-harness';
import type { ClassifierRegistry, RawRouterConfig } from './types';
import { ROUTER_TIERS } from './types';

const directory = new URL('../docs/examples/router-026/', import.meta.url);
const examples = readdirSync(directory).filter((file) =>
  file.endsWith('.json'),
);
const catalog = builtinProviders();
const find = (provider: string, id: string) =>
  catalog
    .find((p) => p.id === provider)
    ?.getModels()
    .find((m) => m.id === id);
const findClassifier: ClassifierRegistry['findOfType'] = (_, provider, id) => {
  const p = catalog.find((p) => p.id === provider);
  const model = p
    ?.getAllModels?.()
    .find((m) => m.type === 'classifier' && m.id === id);
  return p?.classify && model?.type === 'classifier' ? model : undefined;
};
const checked = (raw: RawRouterConfig) => {
  const { config, warnings } = normalizeConfig(raw);
  expect(warnings).toEqual([]);
  return config;
};

// Absent from the pinned 1.5.2 catalog; Sonnet and Opus 5.6 were listed by Pi 1.11.0.
const newer = [
  'anthropic/claude-sonnet-5-6',
  'anthropic/claude-opus-5-6',
  'openai-codex/gpt-6.2-sol',
  'openai-codex/gpt-6.3-astra',
  'zai/glm-5.4',
  'minimax/MiniMax-M4',
  'openrouter/cloudflare/clef-2',
];

describe('0.26 opt-in profiles', () => {
  it.each(examples)(
    'normalizes and resolves eligible cells in %s against the built-in catalog',
    (file) => {
      const raw: unknown = JSON.parse(
        readFileSync(new URL(file, directory), 'utf8'),
      );
      if (!isObjectRecord(raw)) throw new Error('Expected JSON object');
      const config = checked(raw);
      expect(config.advisor?.enabled).not.toBe(true);
      expect(Object.keys(config.profiles).length).toBeGreaterThan(0);
      for (const [name, profile] of Object.entries(config.profiles)) {
        const matrix = buildRouteMatrix(profile, find, false, 100);
        expect(selectBaselinePlan(name, profile, matrix).plan).toBeDefined();
        expect(() =>
          selectBaselinePlan(
            name,
            profile,
            buildRouteMatrix(profile, () => undefined, false, 100),
          ),
        ).toThrow();
        for (const [activity, cells] of Object.entries({
          generic: profile,
          ...profile.activities,
        })) {
          for (const tier of ROUTER_TIERS) {
            const cell = cells[tier];
            if (!cell) continue;
            const { provider, modelId } = parseCanonicalModelRef(cell.model);
            const plan = matrix.plans.find(
              (p) => p.tier === tier && (p.cell ?? 'generic') === activity,
            );
            if (!find(provider, modelId)) {
              expect(newer).toContain(cell.model);
              expect(plan).toBeUndefined();
            } else {
              expect(plan?.attempts[0]).toMatchObject({
                model: cell.model,
                thinking: cell.thinking,
              });
            }
          }
        }
        for (const ref of profile.advisor?.models ?? []) {
          const { provider, modelId } = parseCanonicalModelRef(ref);
          const classifier = findClassifier('classifier', provider, modelId);
          if (!classifier) expect(newer).toContain(ref);
          else {
            expect(classifier.input).toContain('text');
            expect(`${classifier.provider}/${classifier.id}`).toBe(ref);
          }
        }
      }
    },
  );

  it('does not allow the text-only DeepSeek Pro tier for image input', () => {
    const profile = required(checked(deepseek).profiles.deepseek);
    const matrix = buildRouteMatrix(profile, find, true, 100);
    expect(matrix.plans.map((p) => p.tier)).toEqual(['medium', 'low', 'micro']);
    expect(() =>
      selectBaselinePlan('deepseek', profile, matrix, 'high'),
    ).toThrow();
  });

  it.each([false, true])(
    'serves baseline without consent and actually ranks operator-rated docs after approval (%s)',
    async (enabled) => {
      const s = setup();
      const config = checked(auto);
      s.state.currentConfig = config;
      delete s.state.pinnedTierByProfile.balanced;
      s.models.push(
        ...required(catalog.find((p) => p.id === 'openai-codex')).getModels(),
      );
      if (enabled) {
        required(config.advisor).enabled = true;
        required(required(config.profiles.balanced).advisor).models.push(
          auto.advisor.model,
        );
      }
      const classify = vi.fn<ClassifierRegistry['classify']>(
        async (model, context) => {
          const response = classifierResponse(model, context, 'medium');
          response.answers = {
            ...response.answers,
            ...scriptedAnswers(required(corpus.find((f) => f.id === 'fr-new'))),
            route: required(response.answers.route),
          };
          return response;
        },
      );
      Object.assign(s.registry, { findOfType: findClassifier, classify });
      const { result } = await consume(s.stream());
      expect(result.model).toBe(enabled ? 'gpt-6-luna' : 'gpt-6.1-terra');
      expect(classify).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect(s.delegate).toHaveBeenCalledOnce();
      expect(s.state.lastDecision?.engine?.result).toMatchObject({
        engine: 'auto',
        reason: enabled ? 'ranked' : 'bypass',
      });
    },
  );

  it.each(['empty', 'own', 'foreign', 'leaving'])(
    'enforces symmetric isolation even on manual pins: %s',
    async (history) => {
      const s = setup();
      s.models.push(
        required(find('moonshotai', 'kimi-k3.1-pro')),
        required(find('openai-codex', 'gpt-6.1-terra')),
      );
      s.state.currentConfig = checked({
        models: isolated.models,
        profiles: {
          balanced: {
            ...isolated.profiles.kimi,
            low: { model: 'openai-codex/gpt-6.1-terra', thinking: 'medium' },
          },
        },
      });
      s.state.pinnedTierByProfile.balanced =
        history === 'leaving' ? 'low' : 'medium';
      const prior =
        history === 'foreign'
          ? message({ provider: 'openai-codex', model: 'gpt-6.1-terra' })
          : message({ provider: 'moonshotai', model: 'kimi-k3.1-pro' });
      const { result } = await consume(
        s.stream({
          messages: [
            ...(history === 'empty' ? [] : [prior]),
            { role: 'user', content: 'next', timestamp: 2 },
          ],
        }),
      );
      if (history === 'foreign' || history === 'leaving') {
        expect(result.stopReason).toBe('error');
        expect(s.delegate).not.toHaveBeenCalled();
      } else expect(result.model).toBe('kimi-k3.1-pro');
    },
  );
});

describe('offline evidence tooling', () => {
  const row = required(sample[0]);
  it('groups by exact canonical model and effort; counts overrides, explicit zero and gaps separately', () => {
    const input = convertEvidence([
      row,
      { ...row, thinking: 'high', score: 2 },
    ]);
    const model = required(input.models.rating1);
    expect(model.evidence?.low?.score).toEqual(row.score);
    const config = checked({
      models: {
        ...input.models,
        alias: { model: row.model, capability: { low: { docs: 2 } } },
      },
    });
    const report = evidenceCoverage(config);
    expect(report).toHaveLength(1);
    expect(report[0]?.efforts).toEqual(
      expect.arrayContaining([
        { thinking: 'low', declaration: 1, private: 1, bundled: 0, unknown: 6 },
        {
          thinking: 'high',
          declaration: 0,
          private: 8,
          bundled: 0,
          unknown: 0,
        },
        { thinking: 'off', declaration: 0, private: 0, bundled: 0, unknown: 8 },
      ]),
    );
  });
  it('keeps zoned timestamps through conversion and coverage without accepting future instants', () => {
    const observation = { ...row, date: '2026-02-01T00:30:00+01:00' };
    const now = Date.parse('2026-01-31T23:30:00Z');
    const converted = convertEvidence([observation], now);
    expect(evidenceCoverage(converted, now)[0]?.efforts).toContainEqual(
      expect.objectContaining({ thinking: 'low', private: 2 }),
    );
    expect(() => convertEvidence([observation], now - 1)).toThrow();
  });
  it.each([
    {},
    { model: 'router/auto' },
    { model: 'alias' },
    { model: 'a//b' },
    { thinking: 'invalid' },
    { score: -1 },
    { score: { docs: 4 } },
    { date: '2023-02-29' },
    { date: '2099-01-01' },
    { source: 'secret' },
    { confidence: Infinity },
    { outputScale: 0 },
    { extra: 'secret' },
  ])('rejects invalid or duplicate records atomically: %j', (patch) => {
    expect(() => convertEvidence([row, { ...row, ...patch }])).toThrow(
      'Invalid evidence input',
    );
    if (Object.keys(patch).length)
      expect(() => convertEvidence([{ ...row, ...patch }])).toThrow(
        'Invalid evidence input',
      );
  });
  it('rejects empty and oversized input, bad map shapes and conflicting aliases', () => {
    for (const rows of [[], null, Array(257).fill(row)])
      expect(() => convertEvidence(rows)).toThrow();
    expect(() => evidenceCoverage({ models: [] })).toThrow();
    expect(() =>
      evidenceCoverage({
        models: {
          a: { model: row.model, billing: 'plan' },
          b: { model: row.model, billing: 'credits' },
        },
      }),
    ).toThrow();
  });
});

const probeFixture = () => {
  const config = checked(demo);
  const advisor = required(config.advisor);
  advisor.enabled = true;
  const options = {
    live: true,
    approve: advisor.model,
    maxRequests: 2,
    maxUsd: 0.01,
  };
  const target = structuredClone(
    required(findClassifier('classifier', 'openrouter', 'baseten/joey-1')),
  );
  const classify = vi.fn<ClassifierRegistry['classify']>(async (model) => ({
    model: model.id,
    provider: model.provider,
    api: model.api,
    timestamp: 1,
    stopReason: 'stop',
    answers: scriptedAnswers(required(corpus[0])),
    usage: {
      ...message().usage,
      cost: { ...message().usage.cost, total: 0.000001 },
    },
  }));
  const registry: ClassifierRegistry = { findOfType: () => target, classify };
  const run = () =>
    probeClassifier(registry, config, 'classifier-demo', options);
  return { advisor, config, options, target, registry, classify, run };
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('bounded synthetic classifier evaluation', () => {
  it('defaults to offline planning and rejects live flags; no requests even with a registry', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await offline([])).toMatchObject({
      mode: 'dry-run',
      rows: [],
      maxRequests: 8,
    });
    await expect(offline(['--live'])).rejects.toThrow();
    await expect(offline(['replay', 'extra'])).rejects.toThrow();
    const s = probeFixture();
    expect(
      await probeClassifier(s.registry, s.config, 'classifier-demo', {
        approve: s.options.approve,
        maxRequests: 1,
        maxUsd: 0.01,
      }),
    ).toMatchObject({ mode: 'dry-run', rows: [], reservedUsd: 0.00016384 });
    expect(s.classify).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('replays multilingual continuity, ambiguous approvals, tool phases and invalid responses locally', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { rows, invalid } = await replayClassifier();
    expect(rows).toHaveLength(8);
    expect(rows.every((row) => row.agreement)).toBe(true);
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId['es-approval']).toMatchObject({
      goal: 'code',
      relation: 'continuation',
    });
    expect(byId['ja-no-anchor']).toMatchObject({
      outcome: 'uncertain',
      relation: undefined,
    });
    expect(byId['fr-new']).toMatchObject({
      goal: 'docs',
      relation: 'new-task',
    });
    expect(byId['en-verify']).toMatchObject({
      goal: 'code',
      activity: 'ops',
      toolResults: 1,
    });
    expect(byId['en-failure']).toMatchObject({
      goal: 'code',
      activity: 'code',
      toolResults: 1,
    });
    expect(byId['de-execute']).toMatchObject({
      phase: 'execute',
      activity: 'ops',
      toolResults: 1,
    });
    expect(invalid).toEqual([
      { outcome: 'invalid-response', issue: 'unknown-choice' },
      { outcome: 'invalid-response', issue: 'distribution-sum' },
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('uses Pi classify once per item with synthetic text, no retries, bounded signals and per-item agreement', async () => {
    const s = probeFixture();
    const report = await s.run();
    expect(s.classify).toHaveBeenCalledTimes(2);
    for (const [, payload, opts] of s.classify.mock.calls) {
      expect(Object.keys(payload.questions)).toEqual([
        'continuity',
        'route',
        'activity',
        'phase',
      ]);
      expect(payload.images).toBeUndefined();
      expect(opts?.signal).toBeInstanceOf(AbortSignal);
      expect(opts?.maxRetries).toBe(0);
    }
    expect(s.classify.mock.calls[1]?.[1].state.activeGoal).toMatchObject({
      text: corpus[0]?.text,
    });
    expect(report).toMatchObject({
      mode: 'live',
      rows: [{ agreement: true }, { agreement: false }],
    });
    expect(JSON.stringify(report)).not.toMatch(/Añade|adelante|synthetic|joey/);
  });
  it.each([
    { maxRequests: 0 },
    { maxRequests: 9 },
    { maxRequests: 1.2 },
    { maxUsd: NaN },
    { maxUsd: 0 },
    { maxUsd: 0.11 },
    { maxUsd: 0.00001 },
    { approve: 'openrouter/baseten/elephant-1' },
  ])('skips bad limits or mismatched approval %j', async (patch) => {
    const s = probeFixture();
    Object.assign(s.options, patch);
    expect(await s.run()).toHaveProperty('skipped');
    expect(s.classify).not.toHaveBeenCalled();
  });
  it.each([
    'disabled',
    'profile',
    'lookup',
    'unknown',
    'output',
    'window',
    'tier',
    'aborted',
  ])('fails closed for %s', async (reason) => {
    const s = probeFixture();
    if (reason === 'disabled') s.advisor.enabled = false;
    if (reason === 'profile')
      required(s.config.profiles['classifier-demo']).advisor = {
        models: ['openrouter/baseten/joey'],
      };
    if (reason === 'lookup') s.target.provider = 'other';
    if (reason === 'unknown') s.target.cost.input = 0;
    if (reason === 'output') s.target.cost.output = 1;
    if (reason === 'window') s.target.contextWindow = Infinity;
    if (reason === 'tier') s.target.cost.tiers = [];
    if (reason === 'aborted')
      Object.assign(s.options, { signal: AbortSignal.abort() });
    expect(await s.run()).toHaveProperty('skipped');
    expect(s.classify).not.toHaveBeenCalled();
  });
  it.each(['revoked', 'budget', 'missing-cost', 'overrun', 'invalid'])(
    'stops before a second operation: %s',
    async (reason) => {
      const s = probeFixture();
      const original = required(s.classify.getMockImplementation());
      if (reason === 'budget') s.options.maxUsd = 0.0002;
      s.classify.mockImplementationOnce(async (...args) => {
        const response = await original(...args);
        if (reason === 'revoked') delete s.config.advisor;
        if (reason === 'missing-cost') delete response.usage;
        if (reason === 'overrun') required(response.usage).cost.total = 1;
        if (reason === 'invalid') response.answers = {};
        return response;
      });
      await s.run();
      expect(s.classify).toHaveBeenCalledOnce();
    },
  );
  it('blocks a second transport attempt even if a registry retries despite maxRetries', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    const s = probeFixture();
    const original = required(s.classify.getMockImplementation());
    s.classify.mockImplementationOnce(async (model, context, options) => {
      const send = required(options?.fetch);
      await send('https://example.invalid');
      await send('https://example.invalid');
      return original(model, context, options);
    });
    await s.run();
    expect(fetch).toHaveBeenCalledOnce();
    expect(s.classify).toHaveBeenCalledOnce();
  });
  it('cuts off a pending Pi operation and never proceeds on a deadline', async () => {
    vi.useFakeTimers();
    const s = probeFixture();
    s.classify.mockImplementationOnce(() => new Promise(() => {}));
    const pending = s.run();
    await vi.advanceTimersByTimeAsync(3001);
    expect(await pending).toMatchObject({ rows: [{ outcome: 'deadline' }] });
    expect(s.classify).toHaveBeenCalledOnce();
    expect(s.classify.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  });
});
