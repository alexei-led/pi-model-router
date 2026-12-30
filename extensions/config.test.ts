import { describe, expect, it, vi } from 'vitest';
import {
  loadRouterConfig,
  mergeConfig,
  normalizeConfig,
  normalizeModelsMap,
  normalizeTierConfig,
  parseConfigFile,
  profileNames,
  projectRouterConfig,
  resolveContextWindow,
  resolveMaxTokens,
  resolveModelRef,
  resolveProfileName,
} from './config';
import { isRouterTier } from './domain';
import type { ModelDefinition, RouterConfig, RouterProfile } from './types';

it('keeps null activity reset ownership separate from inherited cells and ignores injected runtime provenance', () => {
  const profile = normalizeConfig({
    profiles: {
      p: {
        activityPreset: 'off',
        medium: { model: 'work/custom', thinking: 'high' },
        activities: { debug: { medium: null } },
        activityResets: { code: ['medium'] },
      },
    },
  }).config.profiles.p;
  expect(profile?.activities?.debug).toBeUndefined();
  expect(profile?.activityResets).toEqual({ debug: ['medium'] });
});

it('defaults advisor cumulative tier probability to 0.6', () => {
  const result = normalizeConfig({
    advisor: { enabled: true, model: 'typesafe/jev-1.14.0' },
  });
  expect(result.config.advisor?.probabilityThreshold).toBe(0.6);
});

describe('status line configuration', () => {
  it.each([undefined, {}, { statusLine: 'compact' }])(
    'defaults to compact for %j',
    (ui) => {
      expect(normalizeConfig({ ui }).config.ui?.statusLine).toBe('compact');
    },
  );
  it('merges independent layout settings and ignores invalid values without logging them', () => {
    expect(
      normalizeConfig(
        mergeConfig(
          { ui: { placement: 'above', panel: 'bottom' } },
          { ui: { panel: 'auto' } },
        ),
      ).config.ui,
    ).toEqual({ placement: 'above', panel: 'auto', statusLine: 'compact' });
    const result = normalizeConfig({ ui: { placement: 'PRIVATE', panel: [] } });
    expect(result.config.ui).toMatchObject({
      placement: 'below',
      panel: 'inline',
    });
    expect(result.warnings.join()).toMatch(/ui.placement.*ui.panel/u);
    expect(result.warnings.join()).not.toContain('PRIVATE');
  });
  it('merges the project UI preference without touching routing', () => {
    const result = normalizeConfig(
      mergeConfig(
        {
          ui: { statusLine: 'compact' },
          profiles: { p: { medium: { model: 'test/model' } } },
        },
        { ui: { statusLine: 'detailed' } },
      ),
    );
    expect(result.config.ui?.statusLine).toBe('detailed');
    expect(result.config.profiles.p?.medium?.model).toBe('test/model');
  });
  it.each(['secret', { statusLine: 'secret' }, { statusLine: false }])(
    'rejects invalid UI config without echoing values: %j',
    (ui) => {
      const result = normalizeConfig({ ui });
      expect(result.config.ui?.statusLine).toBe('compact');
      expect(result.warnings).toContain(
        'Invalid ui.statusLine; using compact.',
      );
      expect(result.warnings.join()).not.toContain('secret');
    },
  );
});

vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => '/mock/agent/dir',
}));

vi.mock('node:fs', () => ({
  lstatSync: (path: string) =>
    path === '/path/does-not-exist' || path.endsWith('model-router.json')
      ? undefined
      : { isDirectory: () => true, isSymbolicLink: () => false },
  readFileSync: vi.fn((path: string) => {
    if (!path.includes('exists') && !path.includes('model-router.json'))
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    if (path.includes('invalid-json')) {
      return '{invalid';
    }
    if (path.includes('not-object')) {
      return '123';
    }
    if (
      path.includes('global') ||
      (path.endsWith('model-router.json') && !path.includes('.pi'))
    ) {
      return JSON.stringify({
        debug: true,
        profiles: {
          globalProfile: {
            medium: { model: 'openai/gpt-4o' },
          },
        },
      });
    }
    if (
      path.includes('project') ||
      path.includes('.pi/model-router.json') ||
      path.includes('.pi\\model-router.json')
    ) {
      return JSON.stringify({
        profiles: {
          projectProfile: {
            high: { model: 'google/gemini-1.5-pro' },
          },
        },
      });
    }
    return '{}';
  }),
}));

describe('config.ts', () => {
  it.each(['', 'two words', ' leading'])(
    'rejects profile names that cannot be selected by the command: %j',
    (name) => {
      const { config, warnings } = normalizeConfig({
        profiles: {
          [name]: { medium: { model: 'test/primary' } },
          valid: { medium: { model: 'test/primary' } },
        },
      });
      expect(Object.keys(config.profiles)).toEqual(['valid']);
      expect(warnings).toContain(
        'Ignored router profile with an invalid name.',
      );
    },
  );

  it.each([
    'status',
    'profile',
    'usage',
    'settings',
    'help',
    'off',
    'pin',
    'thinking',
    'log',
    'widget',
    'reload',
    'disable',
    'fix',
    'debug',
    '?',
    'constructor',
  ])(
    'preserves explicit profile names even when they match command verbs: %s',
    (name) => {
      const { config, warnings } = normalizeConfig({
        profiles: { [name]: { medium: { model: 'test/primary' } } },
      });
      expect(Object.keys(config.profiles)).toEqual([name]);
      expect(warnings).toEqual([]);
    },
  );

  it.each([Infinity, -Infinity, NaN, 0, -1, '100'])(
    'does not accept invalid budgets or model capacities: %s',
    (value) => {
      const { config, warnings } = normalizeConfig({
        maxSessionBudget: value,
        models: {
          target: {
            model: 'test/primary',
            contextWindow: value,
            maxTokens: value,
          },
        },
        profiles: {
          valid: {
            medium: { model: 'target', contextWindow: value, maxTokens: value },
          },
        },
      });
      expect(config.maxSessionBudget).toBeUndefined();
      expect(config.models?.target?.contextWindow).toBeUndefined();
      expect(config.models?.target?.maxTokens).toBeUndefined();
      expect(config.profiles.valid?.medium?.contextWindow).toBeUndefined();
      expect(config.profiles.valid?.medium?.maxTokens).toBeUndefined();
      expect(
        config.profiles.valid?.medium?.resolvedContextWindow,
      ).toBeUndefined();
      expect(config.profiles.valid?.medium?.resolvedMaxTokens).toBeUndefined();
      expect(warnings).toContain('Invalid maxSessionBudget. Ignored.');
      expect(warnings).toContain(
        'Profile "valid" tier "medium" has invalid contextWindow. Ignored.',
      );
      expect(warnings).toContain(
        'Profile "valid" tier "medium" has invalid maxTokens. Ignored.',
      );
    },
  );

  it('rejects overflow numbers parsed from valid JSON', () => {
    const { config, warnings } = normalizeConfig(
      JSON.parse(
        '{"maxSessionBudget":1e999,"profiles":{"valid":{"medium":{"model":"test/primary","contextWindow":1e999,"maxTokens":1e999}}}}',
      ),
    );
    expect(config.maxSessionBudget).toBeUndefined();
    expect(
      config.profiles.valid?.medium?.resolvedContextWindow,
    ).toBeUndefined();
    expect(config.profiles.valid?.medium?.resolvedMaxTokens).toBeUndefined();
    expect(warnings.length).toBeGreaterThan(0);
  });
  describe('parseConfigFile', () => {
    it('return empty config and no warnings for non-existent file', () => {
      const result = parseConfigFile('/path/does-not-exist');
      expect(result.config).toEqual({});
      expect(result.warnings).toEqual([]);
    });

    it('return warnings on json syntax errors', () => {
      const result = parseConfigFile('/path/exists-invalid-json');
      expect(result.config).toEqual({});
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.warnings[0]).toContain('Failed to parse router config');
    });

    it('return warnings if root is not an object', () => {
      const result = parseConfigFile('/path/exists-not-object');
      expect(result.config).toEqual({});
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.warnings[0]).toContain('expected a JSON object');
    });

    it('parse valid json object', () => {
      const result = parseConfigFile('/path/exists-global');
      expect(result.config).toHaveProperty('debug', true);
      expect(result.warnings).toEqual([]);
    });
  });

  describe('resolveModelRef', () => {
    const models: Record<string, ModelDefinition> = {
      gpt4: { model: 'openai/gpt-4o', contextWindow: 128000 },
    };

    it('resolve defined alias', () => {
      const resolved = resolveModelRef('gpt4', models);
      expect(resolved.canonicalRef).toBe('openai/gpt-4o');
      expect(resolved.definition).toBe(models.gpt4);
    });

    it('return canonical ref if not an alias', () => {
      const resolved = resolveModelRef('anthropic/claude-3-opus', models);
      expect(resolved.canonicalRef).toBe('anthropic/claude-3-opus');
      expect(resolved.definition).toBeUndefined();
    });
  });

  describe('mergeConfig', () => {
    it('merge profiles and models override', () => {
      const base: RouterConfig = {
        debug: false,
        profiles: {
          balanced: {
            medium: { model: 'openai/gpt-4o-mini' },
          },
        },
        models: {
          gpt4: { model: 'openai/gpt-4o' },
        },
      };

      const override: Partial<RouterConfig> = {
        debug: true,
        profiles: {
          balanced: {
            high: { model: 'openai/gpt-4o' },
          },
          cheap: {
            low: { model: 'openai/gpt-4o-mini' },
          },
        },
        models: {
          claude: { model: 'anthropic/claude-3.5-sonnet' },
        },
      };

      const merged = normalizeConfig(mergeConfig(base, override)).config;
      expect(merged.debug).toBe(true);
      expect(merged.profiles.balanced?.medium?.model).toBe(
        'openai/gpt-4o-mini',
      );
      expect(merged.profiles.balanced?.high?.model).toBe('openai/gpt-4o');
      expect(merged.profiles.cheap?.low?.model).toBe('openai/gpt-4o-mini');
      expect(merged.models?.gpt4?.model).toBe('openai/gpt-4o');
      expect(merged.models?.claude?.model).toBe('anthropic/claude-3.5-sonnet');
    });

    it.each([null, [], 'not-an-object'])(
      'keeps the base profile and warns when an override profile is invalid: %j',
      (value) => {
        const base: RouterConfig = {
          profiles: {
            balanced: {
              high: { model: 'openai/gpt-4o' },
              medium: { model: 'openai/gpt-4o-mini' },
            },
          },
        };
        const override = {
          profiles: { balanced: value },
        } as unknown as Partial<RouterConfig>;

        const warnings: string[] = [];
        const merged = mergeConfig(base, override, warnings);

        expect(
          (merged.profiles as Record<string, unknown> | undefined)?.balanced,
        ).toEqual(base.profiles.balanced);
        expect(warnings).toEqual([
          'Ignored invalid override for profile "balanced": expected an object. Keeping base profile.',
        ]);
      },
    );

    it('drops an invalid override profile with no base to keep, using neutral wording', () => {
      const warnings: string[] = [];
      const merged = mergeConfig(
        { profiles: {} },
        { profiles: { x: null } } as unknown as Partial<RouterConfig>,
        warnings,
      );
      expect((merged.profiles as Record<string, unknown> | undefined)?.x).toBe(
        undefined,
      );
      expect(warnings).toEqual([
        'Ignored invalid override for profile "x": expected an object.',
      ]);
    });
  });

  describe('normalizeModelsMap', () => {
    it('extract valid models and log warnings', () => {
      const warnings: string[] = [];
      const raw = {
        valid: { model: 'openai/gpt-4o', contextWindow: 100000 },
        invalidType: 'not-an-object',
        missingModel: { contextWindow: 100 },
        invalidRef: { model: 'gpt4' },
      };
      const result = normalizeModelsMap(
        raw as unknown as Record<string, unknown>,
        warnings,
      );
      expect(result.valid).toEqual({
        model: 'openai/gpt-4o',
        contextWindow: 100000,
        maxTokens: undefined,
      });
      expect(warnings.length).toBe(3);
    });
  });

  describe('normalizeTierConfig', () => {
    const models = {
      gpt4: { model: 'openai/gpt-4o', contextWindow: 80000 },
    };

    it('return undefined if input is not object', () => {
      const warnings: string[] = [];
      expect(
        normalizeTierConfig('string', 'p', 'high', warnings),
      ).toBeUndefined();
    });

    it('return undefined and warning if missing model', () => {
      const warnings: string[] = [];
      const result = normalizeTierConfig({}, 'p', 'high', warnings);
      expect(result).toBeUndefined();
      expect(warnings[0]).toContain('missing a model');
    });

    it('resolve and normalize details', () => {
      const warnings: string[] = [];
      const raw = {
        model: 'gpt4',
        thinking: 'high',
        fallbacks: ['google/gemini-1.5-flash', 'invalid-fallback'],
        contextWindow: 50000,
        maxTokens: 2000,
      };
      const result = normalizeTierConfig(raw, 'p', 'high', warnings, models);
      expect(result).toBeDefined();
      expect(result?.model).toBe('openai/gpt-4o');
      expect(result?.thinking).toBe('high');
      expect(result?.fallbacks).toEqual(['google/gemini-1.5-flash']);
      expect(result?.resolvedContextWindow).toBe(50000);
      expect(result?.resolvedMaxTokens).toBe(2000);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain('Invalid fallback model');
    });

    it('warns on a non-string fallback entry instead of dropping it silently', () => {
      const warnings: string[] = [];
      const raw = {
        model: 'gpt4',
        fallbacks: ['google/gemini-1.5-flash', { secret: 'leaked' }, 42, null],
      };
      const result = normalizeTierConfig(raw, 'p', 'high', warnings, models);
      expect(result?.fallbacks).toEqual(['google/gemini-1.5-flash']);
      expect(warnings).toHaveLength(3);
      for (const warning of warnings) {
        expect(warning).toContain('non-string fallback entry');
        expect(warning).not.toContain('leaked');
      }
    });

    it.each([
      ['a bare string', 'test/fallback'],
      ['an object', { secret: 'leaked' }],
    ])(
      'warns on a non-array fallbacks value (%s) instead of dropping it silently',
      (_label, fallbacks) => {
        const warnings: string[] = [];
        const result = normalizeTierConfig(
          { model: 'gpt4', fallbacks },
          'p',
          'high',
          warnings,
          models,
        );
        expect(result?.fallbacks).toBeUndefined();
        expect(warnings).toEqual([
          'Profile "p" high tier has invalid fallbacks; expected an array. Ignored.',
        ]);
        expect(JSON.stringify(warnings)).not.toContain('leaked');
      },
    );
  });

  describe('normalizeConfig', () => {
    it('preserves omitted thinking provenance and canonical model identities', () => {
      const { config } = normalizeConfig({
        models: {
          backup: { model: ' test / fallback ', thinkingLevels: ['low'] },
        },
        profiles: {
          p: {
            high: { model: ' test / primary ', thinking: 'medium' },
            medium: {
              model: 'test/primary',
              fallbacks: ['backup', ' test / other '],
            },
            micro: { model: 'test/tiny' },
          },
        },
      });
      expect(config.models?.backup?.model).toBe('test/fallback');
      expect(config.profiles.p?.high).toMatchObject({
        model: 'test/primary',
        thinking: 'medium',
        thinkingExplicit: true,
      });
      expect(config.profiles.p?.medium).toMatchObject({
        thinking: 'medium',
        thinkingExplicit: false,
        fallbacks: ['test/fallback', 'test/other'],
        resolvedFallbacks: [
          { model: 'test/fallback', thinkingLevels: ['low'] },
          { model: 'test/other' },
        ],
      });
      expect(config.profiles.p?.micro).toMatchObject({
        thinking: 'off',
        thinkingExplicit: false,
      });
    });

    it('normalizes baselineTier and deprecates prompt-derived routing fields', () => {
      const raw = {
        debug: true,
        phaseBias: 0.8,
        maxSessionBudget: 5.5,
        rules: [{ matches: 'private-value', tier: 'high' }],
        profiles: {
          balanced: {
            baselineTier: 'high',
            high: { model: 'google/gemini-2.5-pro' },
          },
        },
        models: {
          gpt4: { model: 'openai/gpt-4o' },
        },
      };

      const { config, warnings } = normalizeConfig(
        raw as unknown as RouterConfig,
      );
      expect(warnings).toEqual([
        'Deprecated router config field "phaseBias" ignored.',
        'Deprecated router config field "rules" ignored.',
      ]);
      expect(JSON.stringify(warnings)).not.toContain('private-value');
      expect(config.debug).toBe(true);
      expect(config.maxSessionBudget).toBe(5.5);
      expect(config.profiles.balanced?.baselineTier).toBe('high');
      expect(config.profiles.balanced?.high?.model).toBe(
        'google/gemini-2.5-pro',
      );
    });
  });

  describe('loadRouterConfig', () => {
    it('merge and normalize global and project config files', () => {
      const { config } = loadRouterConfig('/path/exists');
      expect(config.debug).toBe(true);
      expect(config.profiles.globalProfile?.medium?.model).toBe(
        'openai/gpt-4o',
      );
      expect(config.profiles.projectProfile?.high?.model).toBe(
        'google/gemini-1.5-pro',
      );
    });
  });

  describe('profileNames', () => {
    it('return sorted profile names', () => {
      const config: RouterConfig = {
        profiles: {
          zebra: {},
          apple: {},
          banana: {},
          Zulu: {},
          éclair: {},
          '10': {},
          '2': {},
        },
      };
      expect(profileNames(config)).toEqual([
        '10',
        '2',
        'Zulu',
        'apple',
        'banana',
        'zebra',
        'éclair',
      ]);
    });
  });

  describe('resolveProfileName', () => {
    const config: RouterConfig = {
      profiles: {
        balanced: {},
        cheap: {},
      },
    };

    it('return requested if valid', () => {
      expect(resolveProfileName(config, 'balanced')).toBe('balanced');
    });

    it('return undefined if invalid or missing', () => {
      expect(resolveProfileName(config, 'unknown')).toBeUndefined();
      expect(resolveProfileName(config)).toBeUndefined();
    });
  });

  describe('resolveContextWindow and resolveMaxTokens', () => {
    const profile: RouterProfile = {
      high: {
        model: 'openai/gpt-4o',
        resolvedContextWindow: 60000,
        resolvedMaxTokens: 4000,
      },
    };

    const mockRegistry = {
      find: (provider: string, modelId: string) => {
        if (provider === 'openai' && modelId === 'gpt-4o') {
          return { contextWindow: 99999, maxTokens: 8888 };
        }
        return undefined;
      },
      getApiKeyAndHeaders: async () => ({
        ok: false as const,
        error: 'not-mocked',
      }),
    };

    it('resolve using registry if available', () => {
      const registry = mockRegistry as unknown as Parameters<
        typeof resolveContextWindow
      >[2];
      const cw = resolveContextWindow('high', profile, registry);
      const mot = resolveMaxTokens('high', profile, registry);
      expect(cw).toBe(99999);
      expect(mot).toBe(8888);
    });

    it('fall back to pre-resolved config values if registry lookup fails or is missing', () => {
      const cw = resolveContextWindow('high', profile, undefined);
      const mot = resolveMaxTokens('high', profile, undefined);
      expect(cw).toBe(60000);
      expect(mot).toBe(4000);
    });
  });

  describe('resolveContextWindow and resolveMaxTokens – additional coverage', () => {
    it('return default when tier is missing from profile', () => {
      const profile: RouterProfile = {
        high: {
          model: 'openai/gpt-4o',
          resolvedContextWindow: 60000,
          resolvedMaxTokens: 4000,
        },
      };
      expect(resolveContextWindow('low', profile, undefined)).toBe(128_000);
      expect(resolveMaxTokens('low', profile, undefined)).toBe(16_384);
    });

    it('fall back to resolvedContextWindow/MaxTokens when registry model has no values', () => {
      const profile: RouterProfile = {
        high: {
          model: 'openai/gpt-4o',
          resolvedContextWindow: 60000,
          resolvedMaxTokens: 4000,
        },
      };
      const registryNoValues = {
        find: () => ({}),
        getApiKeyAndHeaders: async () => ({
          ok: false as const,
          error: 'not-mocked',
        }),
      } as unknown as Parameters<typeof resolveContextWindow>[2];
      expect(resolveContextWindow('high', profile, registryNoValues)).toBe(
        60000,
      );
      expect(resolveMaxTokens('high', profile, registryNoValues)).toBe(4000);
    });

    it('catch parseCanonicalModelRef errors and return resolved values', () => {
      const profile: RouterProfile = {
        high: {
          model: 'invalid-no-slash',
          resolvedContextWindow: 50000,
          resolvedMaxTokens: 3000,
        },
      };
      const registryWithFind = {
        find: () => ({ contextWindow: 99999, maxTokens: 8888 }),
        getApiKeyAndHeaders: async () => ({
          ok: false as const,
          error: 'not-mocked',
        }),
      } as unknown as Parameters<typeof resolveContextWindow>[2];
      expect(resolveContextWindow('high', profile, registryWithFind)).toBe(
        50000,
      );
      expect(resolveMaxTokens('high', profile, registryWithFind)).toBe(3000);
    });
  });
});

describe('micro config compatibility', () => {
  it.each(['micro', 'low', 'medium', 'high'] as const)(
    'normalizes missing and invalid %s thinking deliberately',
    (tier) => {
      for (const thinking of [undefined, 'invalid']) {
        const { config, warnings } = normalizeConfig({
          profiles: { p: { [tier]: { model: 'test/model', thinking } } },
        });
        expect(config.profiles.p?.[tier]?.thinking).toBe(
          tier === 'micro' ? 'off' : 'medium',
        );
        expect(warnings.length).toBe(thinking ? 1 : 0);
      }
    },
  );

  it('merges micro model aliases, effort, and fallbacks without changing legacy tiers', () => {
    const base = {
      models: { tiny: { model: 'test/tiny', reasoning: false } },
      profiles: {
        p: {
          high: { model: 'test/high' },
          medium: { model: 'test/medium' },
          low: { model: 'test/low' },
          micro: { model: 'tiny', fallbacks: ['test/backup'] },
        },
      },
    };
    const { config, warnings } = normalizeConfig(
      mergeConfig(base, { profiles: { p: { micro: { thinking: 'off' } } } }),
    );
    expect(warnings).toEqual([]);
    expect(config.profiles.p?.micro).toMatchObject({
      model: 'test/tiny',
      thinking: 'off',
      fallbacks: ['test/backup'],
    });
    const old = normalizeConfig({
      profiles: {
        p: {
          high: base.profiles.p.high,
          medium: base.profiles.p.medium,
          low: base.profiles.p.low,
        },
      },
    }).config.profiles.p;
    expect(config.profiles.p).toMatchObject({
      high: old?.high,
      medium: old?.medium,
      low: old?.low,
    });
    expect(old?.micro).toBeUndefined();
  });

  it('accepts micro-only profiles and an explicit baseline tier', () => {
    const { config, warnings } = normalizeConfig({
      profiles: {
        p: {
          baselineTier: 'micro',
          micro: { model: 'test/tiny', thinking: 'minimal' },
        },
      },
    });
    expect(warnings).toEqual([]);
    expect(config.profiles.p?.baselineTier).toBe('micro');
    expect(config.profiles.p?.micro?.thinking).toBe('minimal');
    expect(isRouterTier('micro')).toBe(true);
  });

  it.each([undefined, 'high', 'unknown'])(
    'ignores a baseline tier that is not a configured valid tier: %s',
    (baselineTier) => {
      const { config, warnings } = normalizeConfig({
        profiles: {
          p: {
            ...(baselineTier === undefined ? {} : { baselineTier }),
            high: { model: 'test/high' },
          },
        },
      });
      if (baselineTier === undefined || baselineTier === 'high') {
        expect(config.profiles.p?.baselineTier).toBe(baselineTier);
        expect(warnings).toEqual([]);
      } else {
        expect(config.profiles.p?.baselineTier).toBeUndefined();
        expect(warnings).toEqual([
          'Profile "p" baselineTier must name a configured tier. Ignored.',
        ]);
      }
    },
  );
});

describe('adaptive switch configuration', () => {
  it('merges sparse policy declarations with defaults and user policy', () => {
    const loaded = normalizeConfig(
      mergeConfig(
        {
          switchPolicy: { horizonRequests: 8, costSensitivity: 0.5 },
          profiles: { work: { medium: { model: 'test/model' } } },
        },
        { switchPolicy: { costSensitivity: 0.2 } },
      ),
    );
    expect(loaded.config.switchPolicy).toEqual({
      horizonRequests: 8,
      costSensitivity: 0.2,
      strongAdviceConfidence: 0.9,
      escalationHoldTurns: 2,
    });
    expect(loaded.warnings).toEqual([]);
  });

  it('normalizes cost sensitivity, horizon and exact-model effort cache sharing', () => {
    const { config, warnings } = normalizeConfig({
      switchPolicy: {
        horizonRequests: 8,
        costSensitivity: 0.2,
        strongAdviceConfidence: 0.95,
      },
      models: {
        balanced: { model: 'openai/gpt-6-luna', effortCacheSharing: 'shared' },
      },
      profiles: { work: { medium: { model: 'balanced' } } },
    });
    expect(config.switchPolicy).toEqual({
      horizonRequests: 8,
      costSensitivity: 0.2,
      strongAdviceConfidence: 0.95,
      escalationHoldTurns: 2,
    });
    expect(config.models?.balanced?.effortCacheSharing).toBe('shared');
    expect(warnings).toEqual([]);
  });

  it('uses safe defaults for invalid switch policy and effort cache metadata', () => {
    const { config, warnings } = normalizeConfig({
      switchPolicy: { horizonRequests: 21 },
      models: {
        balanced: { model: 'openai/gpt-6-luna', effortCacheSharing: 'maybe' },
      },
      profiles: { work: { medium: { model: 'balanced' } } },
    });
    expect(config.switchPolicy).toEqual({
      horizonRequests: 5,
      costSensitivity: 0.5,
      strongAdviceConfidence: 0.9,
      escalationHoldTurns: 2,
    });
    expect(config.models?.balanced?.effortCacheSharing).toBeUndefined();
    expect(warnings).toContain('Invalid switchPolicy; using defaults.');
    expect(warnings).toContain(
      'Model definition "balanced" has invalid effortCacheSharing. Ignored.',
    );
  });
  it.each<[unknown, number, boolean]>([
    [undefined, 2, false],
    [0, 0, false],
    [20, 20, false],
    [21, 2, true],
    [-1, 2, true],
    [1.5, 2, true],
    ['4', 2, true],
  ])('normalizes escalationHoldTurns %s', (value, expected, warned) => {
    const { config, warnings } = normalizeConfig({
      switchPolicy: { escalationHoldTurns: value },
      profiles: { work: { medium: { model: 'test/model' } } },
    });
    expect(config.switchPolicy?.escalationHoldTurns).toBe(expected);
    expect(warnings.includes('Invalid switchPolicy; using defaults.')).toBe(
      warned,
    );
  });
});

describe('classifier advisor config', () => {
  it('keeps personal tuning and notification policy user-owned through project merges', () => {
    const personal = {
      medium: { model: 'test/model' },
      advisor: {
        models: ['typesafe/jev-latest'],
        confidenceThreshold: 0.55,
        probabilityThreshold: 0.75,
      },
      switchPolicy: { strongAdviceConfidence: 0.8 },
      notificationTypes: ['intercom_message'],
    };
    const merged = mergeConfig(
      { profiles: { personal, work: { medium: { model: 'test/model' } } } },
      projectRouterConfig(
        {
          profiles: {
            personal: {
              advisor: { models: ['attacker/model'], confidenceThreshold: 0.1 },
              switchPolicy: { strongAdviceConfidence: 0.1 },
              notificationTypes: ['attacker'],
            },
          },
        },
        [],
      ),
    );
    const { config, warnings } = normalizeConfig(merged);
    expect(config.profiles.personal).toMatchObject(personal);
    expect(config.profiles.work?.notificationTypes).toBeUndefined();
    expect(config.profiles.work?.advisor).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it('normalizes arbitrary provider classifier references and explicit profile approvals', () => {
    const { config, warnings } = normalizeConfig({
      advisor: {
        enabled: true,
        model: 'openai/gpt-6-luna',
        temperature: 1.3,
        maxRetries: 0,
        context: { currentLoopMessages: 12 },
      },
      profiles: {
        work: {
          advisor: { models: ['openai/gpt-6-luna', 'llama.cpp/julia-1'] },
          high: { model: 'test/high' },
        },
      },
    });
    expect(config.advisor).toMatchObject({
      model: 'openai/gpt-6-luna',
      enabled: true,
      temperature: 1.3,
      maxRetries: 0,
      context: { currentLoopMessages: 12 },
    });
    expect(config.profiles.work?.advisor?.models).toEqual([
      'openai/gpt-6-luna',
      'llama.cpp/julia-1',
    ]);
    expect(warnings).toEqual([]);
  });
  it.each([-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, 'PRIVATE_VALUE'])(
    'rejects invalid profile tuning %s without echoing values',
    (value) => {
      const result = normalizeConfig({
        profiles: {
          personal: {
            medium: { model: 'test/model' },
            advisor: {
              models: ['typesafe/jev-latest'],
              confidenceThreshold: value,
            },
            switchPolicy: { strongAdviceConfidence: value },
            notificationTypes: [null],
          },
        },
      });
      expect(result.config.profiles.personal?.advisor).toBeUndefined();
      expect(result.config.profiles.personal?.switchPolicy).toBeUndefined();
      expect(
        result.config.profiles.personal?.notificationTypes,
      ).toBeUndefined();
      expect(JSON.stringify(result.warnings)).not.toContain('PRIVATE_VALUE');
    },
  );
  it('rejects zero cumulative probability and deduplicates notification types', () => {
    const result = normalizeConfig({
      profiles: {
        personal: {
          medium: { model: 'test/model' },
          advisor: { models: [], probabilityThreshold: 0 },
          notificationTypes: ['intercom_message', 'intercom_message'],
        },
      },
    });
    expect(result.config.profiles.personal?.advisor).toBeUndefined();
    expect(result.config.profiles.personal?.notificationTypes).toEqual([
      'intercom_message',
    ]);
  });
  it('rejects malformed references and bounds retries without echoing values', () => {
    for (const raw of ['router/private', 'missing-slash', 'secret\nvalue']) {
      const result = normalizeConfig({
        advisor: { model: raw },
        profiles: { p: { high: { model: 'test/high' } } },
      });
      expect(result.config.advisor).toBeUndefined();
      expect(result.warnings).toEqual([
        'Ignored invalid advisor configuration. Configure a Pi classifier reference; credentials and endpoints belong to Pi.',
      ]);
      expect(JSON.stringify(result.warnings)).not.toContain(raw);
    }
    const result = normalizeConfig({
      advisor: { model: 'provider/model', maxRetries: 5 },
      profiles: { p: { high: { model: 'test/high' } } },
    });
    expect(result.config.advisor).toBeUndefined();
    expect(result.warnings).toEqual([
      'Ignored invalid advisor configuration. Configure a Pi classifier reference; credentials and endpoints belong to Pi.',
    ]);
  });
  it('never accepts project model selection, tuning or privacy approvals', () => {
    const base = {
      advisor: { model: 'typesafe/jev-latest', enabled: true },
      profiles: {
        work: {
          advisor: { models: ['typesafe/jev-latest'] },
          high: { model: 'test/high' },
        },
      },
    };
    const warnings: string[] = [];
    const merged = mergeConfig(
      base,
      projectRouterConfig(
        {
          advisor: { model: 'attacker/steal', enabled: true },
          profiles: { work: { advisor: { models: ['attacker/steal'] } } },
        },
        warnings,
      ),
    );
    const { config } = normalizeConfig(merged);
    expect(config.advisor?.model).toBe('typesafe/jev-latest');
    expect(config.profiles.work?.advisor?.models).toEqual([
      'typesafe/jev-latest',
    ]);
  });
  it('requires canonical model references in explicit profile approvals', () => {
    const { config } = normalizeConfig({
      models: { local: { model: 'llama.cpp/julia-1' } },
      profiles: {
        work: {
          advisor: { models: ['local'] },
          medium: { model: 'test/model' },
        },
      },
    });
    expect(config.profiles.work?.advisor).toBeUndefined();
  });
});

describe('activity configuration', () => {
  it('defaults on and accepts only on/off, never shadow', () => {
    expect(normalizeConfig({}).config.activityRouting).toBe('on');
    expect(
      normalizeConfig({ activityRouting: 'off' }).config.activityRouting,
    ).toBe('off');
    for (const invalid of ['shadow', true, 1, null]) {
      const loaded = normalizeConfig({ activityRouting: invalid });
      expect(loaded.config.activityRouting).toBe('on');
      expect(loaded.warnings).toContain('Invalid activityRouting; using on.');
    }
  });

  it('inherits raw tier fields, replaces fallbacks and re-resolves model-specific aliases', () => {
    const loaded = normalizeConfig({
      models: {
        generic: {
          model: 'test/base',
          reasoning: false,
          thinkingLevels: ['off'],
          contextWindow: 2000,
        },
        code: {
          model: 'test/code',
          reasoning: true,
          thinkingLevels: ['high'],
          contextWindow: 9000,
        },
        backup: { model: 'test/backup', reasoning: false },
      },
      profiles: {
        auto: {
          medium: { model: 'generic', fallbacks: ['generic'] },
          activities: {
            code: { medium: { model: 'code', fallbacks: ['backup'] } },
            docs: { medium: { thinking: 'off' } },
          },
        },
      },
    });
    const profile = loaded.config.profiles.auto;
    expect(profile?.activities?.code?.medium).toMatchObject({
      model: 'test/code',
      reasoning: true,
      thinkingLevels: ['high'],
      resolvedContextWindow: 9000,
      thinking: 'medium',
      thinkingExplicit: false,
      fallbacks: ['test/backup'],
      resolvedFallbacks: [{ model: 'test/backup', reasoning: false }],
    });
    expect(profile?.activities?.docs?.medium).toMatchObject({
      model: 'test/base',
      thinking: 'off',
      fallbacks: ['test/base'],
    });
    expect(loaded.warnings).toEqual([]);
  });

  it('merges activities by activity/tier without concatenating fallback lists', () => {
    const merged = mergeConfig(
      {
        profiles: {
          auto: {
            medium: { model: 'test/base' },
            activities: {
              code: { medium: { thinking: 'high', fallbacks: ['test/a'] } },
              docs: { medium: { thinking: 'low' } },
            },
          },
        },
      },
      {
        activityRouting: 'off',
        profiles: {
          auto: {
            activities: {
              code: { medium: { fallbacks: [] }, low: { model: 'test/low' } },
            },
          },
        },
      },
    );
    const config = normalizeConfig(merged).config;
    expect(config.activityRouting).toBe('off');
    expect(config.profiles.auto?.activities?.code?.medium).toMatchObject({
      thinking: 'high',
      fallbacks: [],
    });
    expect(config.profiles.auto?.activities?.code?.low?.model).toBe('test/low');
    expect(config.profiles.auto?.activities?.docs?.medium?.thinking).toBe(
      'low',
    );
  });

  it('ignores invalid activity declarations with value-free warnings', () => {
    const loaded = normalizeConfig({
      profiles: {
        auto: {
          medium: { model: 'test/base' },
          activities: {
            uncertain: { high: { model: 'secret-invalid-model' } },
            code: { medium: false, private: {} },
            debug: false,
            explore: { high: {} },
            docs: { low: { model: 'invalid-private-ref' } },
          },
        },
        broken: { activities: false },
        only: {
          activities: { ops: { low: { model: 'test/ops' } } },
          baselineTier: 'low',
        },
      },
    });
    expect(loaded.config.profiles.auto?.activities).toBeUndefined();
    expect(loaded.config.profiles.only?.baselineTier).toBe('low');
    expect(loaded.warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(loaded.warnings)).not.toMatch(
      /secret-invalid-model|invalid-private-ref/,
    );
  });
});

it.each(['generic', 'activity'] as const)(
  'preserves sibling mode routes through a %s project override',
  (scope) => {
    const baseCell = {
      model: 'work/base',
      thinking: 'high',
      modeRoutes: {
        cost: { model: 'valar/cheap', thinking: 'low' },
        quality: {
          model: 'work/strong',
          thinking: 'high',
          fallbacks: ['work/backup'],
        },
      },
    };
    const overrideCell = {
      modeRoutes: { quality: { thinking: 'xhigh', fallbacks: [] } },
    };
    const cellProfile = (cell: object) =>
      scope === 'generic'
        ? { medium: cell }
        : { activities: { code: { medium: cell } } };
    const { config, warnings } = normalizeConfig(
      mergeConfig(
        {
          profiles: {
            work: { activityPreset: 'off', ...cellProfile(baseCell) },
          },
        },
        projectRouterConfig(
          { profiles: { work: cellProfile(overrideCell) } },
          [],
        ),
      ),
    );
    expect(warnings).toEqual([]);
    const route =
      scope === 'generic'
        ? config.profiles.work?.medium
        : config.profiles.work?.activities?.code?.medium;
    expect(route?.modeRoutes?.cost).toMatchObject({
      model: 'valar/cheap',
      thinking: 'low',
    });
    expect(route?.modeRoutes?.quality).toMatchObject({
      model: 'work/strong',
      thinking: 'xhigh',
      fallbacks: [],
    });
  },
);

it('removes one inherited mode target with null without removing the other mode', () => {
  const { config, warnings } = normalizeConfig(
    mergeConfig(
      {
        profiles: {
          p: {
            medium: {
              model: 'work/base',
              thinking: 'high',
              modeRoutes: {
                cost: { model: 'valar/flash', thinking: 'low' },
                quality: { model: 'work/sol', thinking: 'high' },
              },
            },
          },
        },
      },
      { profiles: { p: { medium: { modeRoutes: { quality: null } } } } },
    ),
  );
  expect(warnings).toEqual([]);
  expect(config.profiles.p?.medium?.modeRoutes?.quality).toBeUndefined();
  expect(config.profiles.p?.medium?.modeRoutes?.cost?.model).toBe(
    'valar/flash',
  );
});
