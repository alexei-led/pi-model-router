import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MODES,
  DEFAULT_SWITCH_POLICY,
  loadRouterConfig,
  normalizeConfig,
  projectRouterConfig,
} from './config';
import { modelMetadata } from './model-metadata';
import { effectivePolicy } from './modes';

const files = new Map<string, unknown>();
vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => '/agent',
}));
vi.mock('node:fs', () => ({
  lstatSync: (path: string) =>
    path === '/path/does-not-exist' || path.endsWith('model-router.json')
      ? undefined
      : { isDirectory: () => true, isSymbolicLink: () => false },
  readFileSync: (path: string) => {
    if (!files.has(path))
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return JSON.stringify(files.get(path));
  },
}));
const GLOBAL = '/agent/model-router.json';
const PROJECT = '/repo/.pi/model-router.json';
beforeEach(() => files.clear());

const tier = { model: 'test/model' };

describe('profile mode', () => {
  it.each(['cost', 'balanced', 'quality'] as const)('accepts %s', (mode) => {
    const { config, warnings } = normalizeConfig({
      profiles: { work: { mode, medium: tier } },
    });
    expect(config.profiles.work?.mode).toBe(mode);
    expect(warnings).toEqual([]);
  });

  it.each(['cheap', 1, null])(
    'ignores invalid mode %j with a warning',
    (mode) => {
      const { config, warnings } = normalizeConfig({
        profiles: { work: { mode, medium: tier } },
      });
      expect(config.profiles.work?.mode).toBeUndefined();
      expect(warnings).toEqual([
        'Profile "work" mode must be cost, balanced or quality. Ignored.',
      ]);
    },
  );
});

describe('mode policy patches', () => {
  it('defaults to the built-in untuned patches', () => {
    expect(normalizeConfig({}).config.modes).toEqual(DEFAULT_MODES);
    expect(DEFAULT_MODES).toEqual({
      cost: { policy: { costSensitivity: 0.8, escalationHoldTurns: 1 } },
      balanced: { policy: {} },
      quality: { policy: { costSensitivity: 0.2, escalationHoldTurns: 4 } },
    });
  });

  it('deep-merges user edits over the built-in patch', () => {
    const { config, warnings } = normalizeConfig({
      modes: {
        cost: { policy: { costSensitivity: 0.9, horizonRequests: 8 } },
        balanced: { policy: { escalationHoldTurns: 3 } },
      },
    });
    expect(config.modes?.cost.policy).toEqual({
      costSensitivity: 0.9,
      escalationHoldTurns: 1,
      horizonRequests: 8,
    });
    expect(config.modes?.balanced.policy).toEqual({ escalationHoldTurns: 3 });
    expect(config.modes?.quality).toEqual(DEFAULT_MODES.quality);
    expect(warnings).toEqual([]);
  });

  it.each([
    ['unknown mode', { thrifty: { policy: {} } }],
    ['unknown policy key', { cost: { policy: { upgradeVote: 3 } } }],
    ['out-of-range value', { cost: { policy: { costSensitivity: 2 } } }],
    ['non-object policy', { cost: { policy: 'cheap' } }],
    ['extra mode key', { cost: { policy: {}, floor: 'low' } }],
    ['non-object modes', 'cost'],
  ])('rejects %s and keeps the built-in patches', (_name, modes) => {
    const { config, warnings } = normalizeConfig({ modes });
    expect(config.modes).toEqual(DEFAULT_MODES);
    expect(warnings).toEqual(['Invalid modes; using built-in mode policies.']);
  });
});

describe('engine, credit cap and movement policy', () => {
  it('leaves optional fields absent for legacy profiles', () => {
    const { config, warnings } = normalizeConfig({
      profiles: { work: { medium: tier } },
    });
    expect(warnings).toEqual([]);
    expect(config.switchPolicy).toStrictEqual(DEFAULT_SWITCH_POLICY);
    expect(config.modes).toStrictEqual(DEFAULT_MODES);
    for (const key of ['engine', 'coldCreditCapUsd', 'switchPolicy'])
      expect(config.profiles.work).not.toHaveProperty(key);
  });

  it.each([
    ['table', 0],
    ['shadow', 0.001],
    ['auto', 1_000_000],
  ])('accepts explicit %s and cap %s', (engine, coldCreditCapUsd) => {
    const { config, warnings } = normalizeConfig({
      profiles: { work: { engine, coldCreditCapUsd, medium: tier } },
    });
    expect(config.profiles.work).toMatchObject({ engine, coldCreditCapUsd });
    expect(warnings).toEqual([]);
  });

  it.each([-1, Number.NaN, Infinity, 1_000_001, 'PRIVATE_VALUE', null])(
    'rejects malformed engine and credit cap %s independently',
    (coldCreditCapUsd) => {
      const { config, warnings } = normalizeConfig({
        profiles: {
          work: {
            engine: 'PRIVATE_VALUE',
            coldCreditCapUsd,
            medium: tier,
            switchPolicy: { stability: false },
          },
        },
      });
      expect(config.profiles.work).not.toHaveProperty('engine');
      expect(config.profiles.work).not.toHaveProperty('coldCreditCapUsd');
      expect(config.profiles.work?.switchPolicy).toEqual({ stability: false });
      expect(warnings).toHaveLength(2);
      expect(warnings.join()).not.toContain('PRIVATE_VALUE');
    },
  );

  it('ignores unknown user profile keys without echoing them during file merges or direct normalization', () => {
    const raw = {
      profiles: { work: { medium: tier, engine: 'auto', PRIVATE_VALUE: true } },
    };
    files.set(GLOBAL, raw);
    for (const result of [normalizeConfig(raw), loadRouterConfig('/repo')]) {
      expect(result.config.profiles.work?.engine).toBe('auto');
      expect(result.config.profiles.work).not.toHaveProperty('PRIVATE_VALUE');
      expect(result.warnings).toEqual([
        'Ignored unknown keys in profile "work". The installed router may be older than the config file.',
      ]);
    }
  });

  it('preserves explicit false and zero in sparse patches across all policy layers', () => {
    const global = {
      stability: true,
      minDwellRequests: 1000,
      upgradeVotes: 1,
      downgradeVotes: 100,
      downgradeMass: 1,
      returnRule: 'apply',
    };
    const profile = {
      stability: false,
      minDwellRequests: 0,
      downgradeVotes: 1,
      returnRule: 'shadow',
    };
    const mode = { upgradeVotes: 100, downgradeMass: 0, returnRule: 'off' };
    const { config, warnings } = normalizeConfig({
      switchPolicy: global,
      profiles: { work: { medium: tier, switchPolicy: profile } },
      modes: { balanced: { policy: mode } },
    });
    expect(warnings).toEqual([]);
    expect(config.switchPolicy).toStrictEqual({
      ...DEFAULT_SWITCH_POLICY,
      ...global,
    });
    expect(config.profiles.work?.switchPolicy).toStrictEqual(profile);
    expect(config.modes?.balanced.policy).toStrictEqual(mode);
    expect(
      effectivePolicy(config, 'balanced', config.profiles.work),
    ).toStrictEqual({
      ...DEFAULT_SWITCH_POLICY,
      ...global,
      ...profile,
      ...mode,
    });
  });

  it.each<Record<string, unknown>>([
    { minDwellRequests: -1 },
    { minDwellRequests: 1001 },
    { minDwellRequests: 0.5 },
    { upgradeVotes: 0 },
    { upgradeVotes: 101 },
    { upgradeVotes: 1.5 },
    { downgradeVotes: 0 },
    { downgradeVotes: 101 },
    { downgradeVotes: Infinity },
    { downgradeMass: -0.01 },
    { downgradeMass: 1.01 },
    { downgradeMass: Number.NaN },
    { stability: 'false' },
    { returnRule: 'PRIVATE_VALUE' },
    { PRIVATE_VALUE: 'off' },
    { constructor: false },
    { ['__proto__']: {} },
  ])('rejects invalid global, mode and profile patches: %j', (invalid) => {
    const policy = { horizonRequests: 2, ...invalid };
    const { config, warnings } = normalizeConfig({
      switchPolicy: policy,
      profiles: { work: { medium: tier, switchPolicy: policy } },
      modes: { cost: { policy } },
    });
    expect(config.switchPolicy).toStrictEqual(DEFAULT_SWITCH_POLICY);
    expect(config.profiles.work).not.toHaveProperty('switchPolicy');
    expect(config.modes).toStrictEqual(DEFAULT_MODES);
    expect(warnings).toHaveLength(3);
    expect(warnings.join()).not.toContain('PRIVATE_VALUE');
  });
});

describe('thinking floor at low and above', () => {
  it.each(['low', 'medium', 'high'] as const)(
    'disables %s with explicit off or minimal',
    (name) => {
      for (const thinking of ['off', 'minimal']) {
        const { config, warnings } = normalizeConfig({
          profiles: {
            work: { micro: tier, [name]: { ...tier, thinking } },
          },
        });
        expect(config.profiles.work?.[name]).toBeUndefined();
        expect(warnings).toEqual([
          `Profile "work" ${name} tier sets thinking ${thinking}; tiers at low and above need thinking. Tier disabled.`,
        ]);
      }
    },
  );

  it('disables an activity cell that inherits or sets off at low', () => {
    const { config, warnings } = normalizeConfig({
      profiles: {
        work: {
          medium: tier,
          activities: { code: { low: { ...tier, thinking: 'minimal' } } },
        },
      },
    });
    expect(config.profiles.work?.activities).toBeUndefined();
    expect(warnings).toContain(
      'Profile "work/code" low tier sets thinking minimal; tiers at low and above need thinking. Tier disabled.',
    );
  });

  it('keeps micro off and non-reasoning models at low', () => {
    const { config, warnings } = normalizeConfig({
      models: { plain: { model: 'test/plain', reasoning: false } },
      profiles: {
        work: {
          micro: { ...tier, thinking: 'off' },
          low: { model: 'plain' },
          medium: { model: 'plain', thinking: 'off' },
        },
      },
    });
    expect(config.profiles.work?.micro?.thinking).toBe('off');
    expect(config.profiles.work?.low).toMatchObject({
      model: 'test/plain',
      thinking: 'off',
    });
    expect(config.profiles.work?.medium?.thinking).toBe('off');
    expect(warnings).toEqual([]);
  });
});

describe('project file allowlist', () => {
  const project = {
    mode: 'cost',
    activityRouting: 'off',
    ui: { statusLine: 'detailed' },
    profiles: {
      work: {
        baselineTier: 'low',
        high: tier,
        medium: tier,
        low: { model: 'test/fast' },
        micro: tier,
        activities: { code: { medium: tier } },
      },
    },
  };

  it('keeps routes, display and mode', () => {
    const warnings: string[] = [];
    expect(projectRouterConfig(project, warnings)).toEqual(project);
    expect(warnings).toEqual([]);
  });

  it.each([
    ['switchPolicy', { switchPolicy: { costSensitivity: 0 } }],
    ['modes', { modes: { cost: { policy: {} } } }],
    [
      'model aliases',
      {
        models: { fast: { model: 'test/fast', effortCacheSharing: 'shared' } },
      },
    ],
    ['maxSessionBudget', { maxSessionBudget: 1000 }],
    ['debug', { debug: true }],
    ['rules', { rules: [] }],
    ['phaseBias', { phaseBias: 1 }],
    ['an unknown key', { exfiltrate: 'secret-value' }],
    ['profile mode', { profiles: { work: { mode: 'quality' } } }],
    ['an unknown profile key', { profiles: { work: { budget: 1 } } }],
  ])('rejects %s without echoing values', (_name, raw: object) => {
    const warnings: string[] = [];
    const kept = projectRouterConfig(raw, warnings);
    expect(kept).toEqual('profiles' in raw ? { profiles: { work: {} } } : {});
    expect(warnings).toEqual([
      'Ignored project router settings: a project file may set only routes, display and mode.',
    ]);
    expect(JSON.stringify(warnings)).not.toContain('secret-value');
  });

  it('keeps the classifier warning for advisor keys', () => {
    const warnings: string[] = [];
    projectRouterConfig(
      { advisor: { enabled: true }, profiles: { work: { advisor: {} } } },
      warnings,
    );
    expect(warnings).toEqual([
      'Ignored project advisor settings: classifier selection, tuning and profile approvals belong only in user config.',
    ]);
  });

  it('cannot change user policy, budget or debug through the project file', () => {
    files.set(GLOBAL, {
      debug: false,
      maxSessionBudget: 5,
      switchPolicy: { costSensitivity: 0.5 },
      profiles: { work: { medium: tier } },
    });
    files.set(PROJECT, {
      debug: true,
      maxSessionBudget: 1000,
      switchPolicy: { costSensitivity: 0 },
      modes: { cost: { policy: { costSensitivity: 0 } } },
    });
    const { config } = loadRouterConfig('/repo');
    expect(config.debug).toBe(false);
    expect(config.maxSessionBudget).toBe(5);
    expect(config.switchPolicy?.costSensitivity).toBe(0.5);
    expect(config.modes).toEqual(DEFAULT_MODES);
  });

  it('keeps user metadata and patches even when a project changes route declarations', () => {
    const metadata = {
      ...tier,
      requiresOwnHistory: true,
      billing: 'credits',
      autoUse: { cost: 'excluded' },
      cache: { mode: 'disabled' },
      capability: { high: 1 },
      evidence: {
        high: { score: 1, confidence: 1, source: 'local', date: '2024-02-29' },
      },
    };
    const profile = {
      engine: 'shadow',
      coldCreditCapUsd: 0,
      switchPolicy: { stability: true, upgradeVotes: 3 },
    };
    files.set(GLOBAL, {
      models: { restricted: metadata },
      switchPolicy: { returnRule: 'shadow' },
      modes: { cost: { policy: { downgradeMass: 1 } } },
      profiles: { work: { ...profile, medium: { model: 'restricted' } } },
    });
    const attack = {
      ...tier,
      requiresOwnHistory: false,
      billing: 'plan',
      autoUse: { cost: 'normal' },
      cache: { mode: 'automatic' },
      capability: { high: 3 },
      evidence: { high: 'PRIVATE_VALUE' },
    };
    const override = {
      engine: 'auto',
      coldCreditCapUsd: 100,
      switchPolicy: { stability: false },
    };
    files.set(PROJECT, {
      mode: 'cost',
      models: { restricted: attack, second: attack },
      switchPolicy: { returnRule: 'apply' },
      modes: { cost: { policy: { downgradeMass: 0 } } },
      profiles: {
        work: {
          ...override,
          medium: { ...attack, thinking: 'high', fallbacks: ['restricted'] },
        },
        other: { ...override, low: attack },
      },
    });
    const { config, warnings } = loadRouterConfig('/repo');
    expect(config.projectMode).toBe('cost');
    expect(config.profiles.work).toMatchObject(profile);
    expect(config.profiles.work?.medium).toMatchObject({
      ...tier,
      thinking: 'high',
      resolvedFallbacks: [metadata],
    });
    expect(config.profiles.other?.low).not.toHaveProperty('billing');
    expect(config.profiles.other).not.toHaveProperty('engine');
    expect(config.profiles.other).not.toHaveProperty('coldCreditCapUsd');
    expect(config.profiles.other).not.toHaveProperty('switchPolicy');
    expect(config.switchPolicy?.returnRule).toBe('shadow');
    expect(config.modes?.cost.policy.downgradeMass).toBe(1);
    expect(modelMetadata(config, tier.model)).toMatchObject(metadata);
    expect(config.models).not.toHaveProperty('second');
    expect(warnings).toEqual([
      'Ignored project router settings: a project file may set only routes, display and mode.',
    ]);
  });

  it('reads the project mode separately from profile modes', () => {
    files.set(GLOBAL, { profiles: { work: { mode: 'cost', medium: tier } } });
    files.set(PROJECT, { mode: 'quality' });
    const { config, warnings } = loadRouterConfig('/repo');
    expect(config.projectMode).toBe('quality');
    expect(config.profiles.work?.mode).toBe('cost');
    expect(warnings).toEqual([]);
  });

  it('ignores an invalid project mode with a warning', () => {
    files.set(PROJECT, { mode: 'cheapest' });
    const { config, warnings } = loadRouterConfig('/repo');
    expect(config.projectMode).toBeUndefined();
    expect(warnings).toEqual([
      'Project mode must be cost, balanced or quality. Ignored.',
    ]);
  });

  it('ignores a top-level mode in user config', () => {
    files.set(GLOBAL, { mode: 'cost', profiles: { work: { medium: tier } } });
    const { config, warnings } = loadRouterConfig('/repo');
    expect(config.projectMode).toBeUndefined();
    expect(warnings).toEqual([
      'Ignored top-level mode in user config: set mode on each profile.',
    ]);
  });
});
