import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { registerCommands } from './commands';
import { normalizeConfig } from './config';
import { aggregateDecisions } from './observability/stats';
import { createProviderHolds } from './provider-failover';
import { model, required } from './test/fixtures';
import type {
  RouterConfig,
  RouterPinByProfile,
  RouterRuntimeActions,
  RouterThinkingByProfile,
  RoutingDecision,
} from './types';

type CommandState = Parameters<typeof registerCommands>[1];
type MutableCommandState = {
  -readonly [Key in keyof CommandState]: CommandState[Key];
};

const buildMockPi = () => {
  let registered: Parameters<ExtensionAPI['registerCommand']>[1] | undefined;
  return {
    registerCommand: (
      name: string,
      cmd: Parameters<ExtensionAPI['registerCommand']>[1],
    ) => {
      if (name === 'router') registered = cmd;
    },
    setModel: vi.fn().mockResolvedValue(true),
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
    command: () => {
      if (!registered?.getArgumentCompletions)
        throw new Error('Router command with completions was not registered');
      const complete = registered.getArgumentCompletions;
      return {
        ...registered,
        complete: (prefix: string) => {
          const completions = complete(prefix);
          if (completions instanceof Promise)
            throw new Error('Expected synchronous completions');
          return completions?.map((item) => item.value) ?? null;
        },
      };
    },
  };
};

const buildMockCtx = () => ({
  ui: { notify: vi.fn(), setStatus: vi.fn(), setWidget: vi.fn() },
  modelRegistry: {
    find: vi
      .fn()
      .mockImplementation((provider: string, modelId: string) =>
        provider === 'router' || provider === 'openai'
          ? model(modelId, { provider })
          : null,
      ),
  },
  model: { provider: 'router', id: 'balanced' },
});

const decision: RoutingDecision = {
  profile: 'balanced',
  tier: 'medium',
  targetProvider: 'openai',
  targetModelId: 'gpt-4o-mini',
  targetLabel: 'openai/gpt-4o-mini',
  reasonCode: 'baseline',
  thinking: 'medium',
  timestamp: Date.now(),
};

const buildState = (): MutableCommandState => ({
  currentConfig: normalizeConfig({
    profiles: {
      balanced: {
        high: { model: 'openai/gpt-4o' },
        medium: { model: 'openai/gpt-4o-mini' },
        micro: { model: 'openai/tiny' },
      },
      cheap: { low: { model: 'openai/gpt-4o-micro' } },
    },
  }).config as RouterConfig,
  routerEnabled: true,
  selectedProfile: 'balanced',
  pinnedTierByProfile: {} as RouterPinByProfile,
  thinkingByProfile: {} as RouterThinkingByProfile,
  modeOverride: undefined,
  engineOverride: undefined,
  queuedEffort: undefined,
  get decisionStats() {
    return aggregateDecisions(this.debugHistory);
  },
  activeHolds: [],
  replaySize: 0,
  lastDecision: decision,
  lastNonRouterModel: 'openai/gpt-4o',
  accumulatedCost: 0.05,
  debugEnabled: false,
  widgetEnabled: false,
  debugHistory: [decision],
  lastConfigWarnings: [],
});

const setup = (mutate?: (state: MutableCommandState) => void) => {
  const pi = buildMockPi();
  const state = buildState();
  mutate?.(state);
  const runtime = {
    setEngine: vi.fn<RouterRuntimeActions['setEngine']>((engine) => {
      state.engineOverride = engine;
      return true;
    }),
    setEffort: vi.fn<RouterRuntimeActions['setEffort']>((action) => {
      state.queuedEffort = action === 'cancel' ? undefined : action;
      return true;
    }),
    resetCache: vi.fn(() => true),
    exportReplay: vi.fn(() => 1),
  };
  const actions = {
    isCurrentContext: () => true,
    runtimeActions: () => runtime,
    exportReplay: runtime.exportReplay,
    persistState: vi.fn(() => true),
    updateStatus: vi.fn(),
    clearDebugHistory: vi.fn((ctx: ExtensionContext) => {
      state.debugHistory = [];
      actions.persistState();
      actions.updateStatus(ctx);
      return true;
    }),
    reloadConfig: vi.fn(() => true),
    ensureValidActiveRouterProfile: vi.fn(),
    switchToRouterProfile: vi.fn().mockResolvedValue(true),
    syncPiThinkingLevel: vi.fn(),
  };
  const ctx = buildMockCtx();
  registerCommands(pi as unknown as ExtensionAPI, state, actions);
  const cmd = pi.command();
  const run = (args: string) =>
    cmd.handler(args, ctx as unknown as ExtensionCommandContext);
  const lastNotice = () => ctx.ui.notify.mock.calls.at(-1) ?? [];
  return { pi, state, actions, ctx, cmd, run, lastNotice, runtime };
};

describe('unified Router commands', () => {
  it('registers only /router and opens overview, usage and settings', async () => {
    const pi = buildMockPi();
    const register = vi.spyOn(pi, 'registerCommand');
    const open = vi.fn().mockResolvedValue(undefined);
    const s = setup();
    registerCommands(pi as unknown as ExtensionAPI, s.state, s.actions, open);
    expect(register.mock.calls.map(([name]) => name)).toEqual(['router']);
    for (const [args, tab] of [
      ['', 'now'],
      ['usage', 'usage'],
      ['settings', 'settings'],
    ]) {
      await pi
        .command()
        .handler(args ?? '', s.ctx as unknown as ExtensionCommandContext);
      expect(open).toHaveBeenLastCalledWith(s.ctx, tab);
    }
    await pi
      .command()
      .handler('usage extra', s.ctx as unknown as ExtensionCommandContext);
    expect(open).toHaveBeenCalledTimes(3);
  });
  it.each([
    'usage',
    'settings',
    'status',
    'profile',
    'decisions',
    'candidates',
    'cache',
    'holds',
    'evidence',
    'engine',
    'effort',
    'replay',
  ])('keeps profile %s addressable explicitly', async (name) => {
    const s = setup((state) => {
      state.currentConfig = normalizeConfig({
        profiles: { [name]: { medium: { model: 'openai/medium' } } },
      }).config;
    });
    expect(s.state.currentConfig.profiles[name]).toBeDefined();
    await s.run(`profile ${name}`);
    expect(s.actions.switchToRouterProfile).toHaveBeenCalledWith(name, s.ctx);
  });
});

describe('/router surface', () => {
  it.each(['constructor', 'toString', 'hasOwnProperty'])(
    'shows auto pin for unpinned prototype-like profile %s',
    async (profile) => {
      const s = setup((state) => {
        state.selectedProfile = profile;
        state.currentConfig = normalizeConfig({
          profiles: { [profile]: { medium: { model: 'openai/gpt-4o' } } },
        }).config;
      });
      s.ctx.model.id = profile;
      await s.run('pin');
      expect(s.lastNotice()[0]).toBe(`Pin: auto (profile ${profile})`);
      await s.run('pin low');
      await s.run('pin auto');
      await s.run('pin');
      expect(s.lastNotice()[0]).toBe(`Pin: auto (profile ${profile})`);
    },
  );

  it('offers one command family and completes profiles only as arguments', () => {
    const { cmd } = setup();
    expect(cmd.complete('')).toEqual([
      'status',
      'routes',
      'classifier',
      'usage',
      'report',
      'settings',
      'profile',
      'off',
      'pin',
      'thinking',
      'mode',
      'engine',
      'effort',
      'decisions',
      'candidates',
      'cache',
      'holds',
      'evidence',
      'replay',
      'log',
      'widget',
      'reload',
      'help',
    ]);
    expect(cmd.complete('p')).toEqual(['profile', 'pin']);
    expect(cmd.complete('ch')).toBeNull();
  });

  it('completes verb arguments without retired forms', () => {
    const { cmd } = setup();
    expect(cmd.complete('pin ')).toEqual([
      'pin auto',
      'pin high',
      'pin medium',
      'pin low',
      'pin micro',
    ]);
    expect(cmd.complete('pin mi')).toEqual(['pin micro']);
    expect(cmd.complete('thinking ')).toContain('thinking auto');
    expect(cmd.complete('thinking ')).toContain('thinking max');
    expect(cmd.complete('thinking high ')).toBeNull();
    expect(cmd.complete('log ')).toEqual(['log on', 'log off', 'log clear']);
    expect(cmd.complete('widget ')).toBeNull();
    expect(cmd.complete('debug ')).toBeNull();
    expect(cmd.complete('profile ')).toEqual([
      'profile balanced',
      'profile cheap',
    ]);
  });

  it.each([
    ['disable', '/router off'],
    ['fix high', '/router pin <tier>'],
    ['debug show', '/router log'],
    ['?', '/router help'],
  ])(
    'answers retired verb %s with its replacement and does nothing',
    async (args, replacement) => {
      const { run, lastNotice, state, actions } = setup();
      await run(args);
      expect(lastNotice()[0]).toContain(`use ${replacement}`);
      expect(lastNotice()[1]).toBe('error');
      expect(state.pinnedTierByProfile).toEqual({});
      expect(actions.switchToRouterProfile).not.toHaveBeenCalled();
      expect(actions.persistState).not.toHaveBeenCalled();
    },
  );

  it('rejects unknown verbs and points at help', async () => {
    const { run, lastNotice } = setup();
    await run('bogus');
    expect(lastNotice()[0]).toContain('Unknown router command: bogus');
    expect(lastNotice()[0]).toContain('/router help');
  });

  it('prints usage for help and for verbs given extra arguments', async () => {
    const { run, lastNotice } = setup();
    await run('help');
    const [text, level] = lastNotice();
    expect(level).toBe('info');
    for (const verb of ['pin', 'thinking', 'log', 'widget', 'off', 'reload'])
      expect(text).toContain(`/router ${verb}`);
    expect(text).not.toContain('debug');
    expect(text).not.toContain('fix');
    for (const args of ['help x', 'widget on', 'off now', 'reload all'])
      await run(args).then(() => expect(lastNotice()[1]).toBe('error'));
  });
});

describe('/router status', () => {
  it.each(['status', 'log', 'decisions'])(
    'labels the delegated target but withholds mismatched effort in %s',
    async (command) => {
      const s = setup();
      const mismatch: RoutingDecision = {
        ...decision,
        thinking: 'xhigh',
        generation: {
          transition: 'initial',
          contextTruncated: false,
          attempts: 1,
          inputTokens: 10,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          modelMismatch: true,
          reportedModel: 'PRIVATE-id',
          delegatedThinking: 'xhigh',
          messageThinking: 'max',
        },
      };
      s.state.lastDecision = mismatch;
      s.state.debugHistory = [mismatch];
      await s.run(command);
      const [text] = s.lastNotice();
      expect(text).toContain(
        'delegated openai/gpt-4o-mini · effort unknown · model mismatch',
      );
      expect(text).not.toMatch(/PRIVATE|xhigh|max/);
    },
  );

  it('summarizes profile, pin, thinking, cost, Jev and the last decision', async () => {
    const { run, lastNotice, state } = setup((s) => {
      s.currentConfig.maxSessionBudget = 10;
      s.pinnedTierByProfile.balanced = 'high';
      s.lastConfigWarnings = ['Warning 1'];
    });
    await run('');
    const [text, level] = lastNotice();
    expect(level).toBe('info');
    expect(text.split('\n')[0]).toBe('Router on');
    expect(text).toContain('Profile balanced · available: balanced, cheap');
    expect(text).toContain('Pin: balanced:high');
    expect(text).toContain(
      'Cost $0.05 catalog, advice excluded · soft budget $10.00',
    );
    expect(text).toContain('/router settings');
    expect(text).toContain('preset none (unrecognized routes)');
    expect(text.split('\n').length).toBeLessThanOrEqual(8);
    expect(text).toContain('▂▄▆ GPT 4o Mini · medium  = baseline');
    expect(text).toContain('Warning 1');
    state.lastDecision = undefined;
    await run('');
    expect(lastNotice()[0]).not.toContain('GPT 4o Mini');
  });

  it('draws status and log as session entries in the TUI, not as notices', async () => {
    const { run, pi, ctx } = setup();
    Object.assign(ctx, { mode: 'tui' });
    await run('status');
    await run('log');
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    expect(pi.appendEntry).toHaveBeenNthCalledWith(1, 'router-output', {
      title: 'Router on',
      lines: expect.arrayContaining([
        expect.stringContaining('▂▄▆ GPT 4o Mini · medium'),
      ]),
    });
    expect(pi.appendEntry).toHaveBeenNthCalledWith(2, 'router-output', {
      title: 'Router log: off; /router log on collects new decisions',
      lines: expect.arrayContaining(['Recent decisions:']),
    });
  });

  it('writes the shareable report outside model context', async () => {
    const { run, pi, ctx, cmd } = setup();
    Object.assign(ctx, { mode: 'tui' });
    await run('report');
    expect(pi.appendEntry).toHaveBeenCalledWith('router-output', {
      title: 'Router report',
      lines: expect.arrayContaining([
        expect.stringContaining('Retained branch only'),
      ]),
    });
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(cmd.complete('rep')).toContain('report');
  });

  it('keeps one-line confirmations as notices in the TUI', async () => {
    const { run, pi, ctx } = setup();
    Object.assign(ctx, { mode: 'tui' });
    await run('pin high');
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      'Router pinned to high',
      'info',
    );
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it('keeps advisor credentials out of short status', async () => {
    const { run, lastNotice } = setup((s) => {
      s.currentConfig = normalizeConfig({
        advisor: { enabled: true, apiKey: 'synthetic', timeoutMs: 3000 },
        profiles: {
          balanced: {
            advisor: { enabled: true },
            high: { model: 'openai/gpt-4o' },
          },
        },
      }).config;
    });
    await run('');
    expect(lastNotice()[0]).toContain('/router settings');
    expect(lastNotice()[0]).not.toContain('synthetic');
  });
});

describe('/router profile and off', () => {
  it('switches to a configured profile and reports the result', async () => {
    const { run, actions, ctx, lastNotice } = setup();
    await run('profile cheap');
    expect(actions.switchToRouterProfile).toHaveBeenCalledWith('cheap', ctx);
    expect(lastNotice()[0]).toContain('Router profile: balanced');
  });

  it('does not report success when the switch fails', async () => {
    const { run, actions, ctx } = setup();
    actions.switchToRouterProfile.mockResolvedValueOnce(false);
    await run('profile cheap');
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it('restores the previous non-router model on off', async () => {
    const { run, pi, state, actions, lastNotice } = setup();
    await run('off');
    expect(pi.setModel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'gpt-4o', provider: 'openai' }),
    );
    expect(state.routerEnabled).toBe(false);
    expect(actions.persistState).toHaveBeenCalled();
    expect(lastNotice()[0]).toContain('Router off. Restored openai/gpt-4o');
  });

  it.each([
    [
      'no recorded model',
      (s: MutableCommandState) => {
        s.lastNonRouterModel = undefined;
      },
      'warning',
    ],
    [
      'unavailable model',
      (s: MutableCommandState) => {
        s.lastNonRouterModel = 'missing/model';
      },
      'error',
    ],
  ])(
    'keeps the router on when off cannot restore (%s)',
    async (_label, mutate, level) => {
      const { run, state, pi, lastNotice } = setup(mutate);
      await run('off');
      expect(pi.setModel).not.toHaveBeenCalled();
      expect(state.routerEnabled).toBe(true);
      expect(lastNotice()[1]).toBe(level);
    },
  );

  it('keeps the router on when Pi refuses the model switch', async () => {
    const { run, state, pi, lastNotice } = setup();
    pi.setModel.mockResolvedValueOnce(false);
    await run('off');
    expect(state.routerEnabled).toBe(true);
    expect(lastNotice()[1]).toBe('error');
  });
});

describe('/router pin', () => {
  it('pins, shows and clears the active profile pin', async () => {
    const { run, state, actions, lastNotice } = setup();
    await run('pin');
    expect(lastNotice()[0]).toBe('Pin: auto (profile balanced)');
    await run('pin MICRO');
    expect(state.pinnedTierByProfile.balanced).toBe('micro');
    expect(lastNotice()[0]).toBe('Router pinned to micro');
    await run('pin');
    expect(lastNotice()[0]).toBe('Pin: micro (profile balanced)');
    await run('pin auto');
    expect(state.pinnedTierByProfile.balanced).toBeUndefined();
    expect(lastNotice()[0]).toContain('pin cleared');
    expect(actions.persistState).toHaveBeenCalledTimes(2);
    expect(actions.updateStatus).toHaveBeenCalledTimes(2);
  });

  it.each(['pin ultra', 'pin high medium'])(
    'rejects %s with usage and no state change',
    async (args) => {
      const { run, state, actions, lastNotice } = setup();
      await run(args);
      expect(lastNotice()).toEqual([
        'Usage: /router pin <auto|high|medium|low|micro>',
        'error',
      ]);
      expect(state.pinnedTierByProfile).toEqual({});
      expect(actions.persistState).not.toHaveBeenCalled();
    },
  );

  it('requires an active profile', async () => {
    const { run, lastNotice } = setup((s) => {
      s.selectedProfile = undefined;
    });
    await run('pin high');
    expect(lastNotice()[0]).toContain('No router profile is active');
    expect(lastNotice()[1]).toBe('error');
  });
});

describe('/router thinking', () => {
  it('applies one level to every tier, syncs Pi, and clears with auto', async () => {
    const { run, state, actions, lastNotice } = setup();
    await run('thinking');
    expect(lastNotice()[0]).toContain('Thinking override: none');
    await run('thinking high');
    expect(state.thinkingByProfile.balanced).toEqual({
      high: 'high',
      medium: 'high',
      low: 'high',
      micro: 'high',
    });
    expect(actions.syncPiThinkingLevel).toHaveBeenLastCalledWith('high');
    expect(lastNotice()[0]).toContain('Router thinking set to high');
    await run('thinking auto');
    expect(state.thinkingByProfile.balanced).toBeUndefined();
    expect(actions.syncPiThinkingLevel).toHaveBeenLastCalledWith('medium');
    expect(lastNotice()).toEqual(['Router thinking override cleared', 'info']);
  });

  it.each(['max', 'minimal'])(
    'rejects %s when the profile has no eligible route, without mutating state',
    async (level) => {
      const { run, state, actions, ctx, lastNotice } = setup((s) => {
        s.thinkingByProfile.balanced = { high: 'high' };
      });
      ctx.modelRegistry.find.mockReturnValue(undefined);
      await run(`thinking ${level}`);
      expect(state.thinkingByProfile.balanced).toEqual({ high: 'high' });
      expect(actions.persistState).not.toHaveBeenCalled();
      expect(actions.syncPiThinkingLevel).not.toHaveBeenCalled();
      expect(lastNotice()[0]).toContain('leaves no eligible route');
      expect(lastNotice()[1]).toBe('warning');
    },
  );

  it.each(['max', 'minimal'])(
    'accepts %s by clamping to the nearest level each live model supports',
    async (level) => {
      const { run, state, actions, ctx } = setup((s) => {
        s.thinkingByProfile.balanced = { high: 'high' };
      });
      ctx.modelRegistry.find.mockImplementation((provider, id) =>
        model(id, { provider, thinkingLevelMap: { max: null, minimal: null } }),
      );
      await run(`thinking ${level}`);
      expect(state.thinkingByProfile.balanced).toEqual({
        high: level,
        medium: level,
        low: level,
        micro: level,
      });
      expect(actions.persistState).toHaveBeenCalledOnce();
      expect(actions.syncPiThinkingLevel).toHaveBeenLastCalledWith(level);
    },
  );

  it('names tiers that run the override at another level and still applies it', async () => {
    const { run, state, ctx, lastNotice } = setup((s) => {
      s.currentConfig.profiles.balanced = {
        high: { model: 'openai/gpt-4o', thinkingLevels: ['max'] },
        medium: {
          model: 'openai/gpt-4o-mini',
          thinkingLevels: ['low', 'medium'],
        },
      };
    });
    ctx.modelRegistry.find.mockImplementation((provider, id) =>
      model(id, { provider, thinkingLevelMap: { max: 'max', off: null } }),
    );
    await run('thinking max');
    expect(state.thinkingByProfile.balanced?.high).toBe('max');
    expect(lastNotice()).toEqual([
      'Router thinking set to max; medium runs at medium',
      'info',
    ]);
  });

  it.each(['thinking high max', 'thinking ultra'])(
    'rejects the retired per-tier form and unknown levels: %s',
    async (args) => {
      const { run, state, lastNotice } = setup();
      await run(args);
      expect(lastNotice()[0]).toMatch(/^Usage: \/router thinking <auto\|/);
      expect(lastNotice()[1]).toBe('error');
      expect(state.thinkingByProfile).toEqual({});
    },
  );
});

describe('/router log', () => {
  it('shows stats and history, and reports collection state', async () => {
    const { run, lastNotice, state } = setup();
    await run('log');
    const [text, level] = lastNotice();
    expect(level).toBe('info');
    expect(text).toContain(
      'Router log: off; /router log on collects new decisions',
    );
    expect(text).toContain('Recent decisions:');
    expect(text).toContain('gpt-4o-mini');
    state.debugHistory.length = 0;
    state.debugEnabled = true;
    await run('log');
    expect(lastNotice()[0]).toContain('Router log: on');
    expect(lastNotice()[0]).toContain('No recent routing decisions.');
  });

  it('turns collection on and off and clears history', async () => {
    const { run, state, actions, lastNotice } = setup();
    await run('log on');
    expect(state.debugEnabled).toBe(true);
    expect(lastNotice()).toEqual(['Router log on', 'info']);
    await run('log clear');
    expect(state.debugHistory).toEqual([]);
    expect(state.debugEnabled).toBe(true);
    await run('log off');
    expect(state.debugEnabled).toBe(false);
    expect(actions.persistState).toHaveBeenCalledTimes(3);
    expect(actions.clearDebugHistory).toHaveBeenCalledWith(expect.any(Object));
    expect(actions.updateStatus).toHaveBeenCalledOnce();
  });

  it.each(['log show', 'log stats', 'log toggle', 'log on off'])(
    'rejects %s with usage',
    async (args) => {
      const { run, lastNotice, state } = setup();
      await run(args);
      expect(lastNotice()).toEqual([
        'Usage: /router log [on|off|clear]',
        'error',
      ]);
      expect(state.debugEnabled).toBe(false);
    },
  );
});

describe('/router widget and reload', () => {
  it('toggles the widget on each call', async () => {
    const { run, state, actions, lastNotice } = setup();
    await run('widget');
    expect(state.widgetEnabled).toBe(true);
    expect(lastNotice()).toEqual(['Router widget on', 'info']);
    await run('widget');
    expect(state.widgetEnabled).toBe(false);
    expect(actions.updateStatus).toHaveBeenCalledTimes(2);
  });

  it('reloads config, revalidates the profile and lists profiles', async () => {
    const { run, actions, ctx, lastNotice } = setup();
    await run('reload');
    expect(actions.reloadConfig).toHaveBeenCalledWith(ctx, {
      manual: true,
      deferStatus: true,
    });
    expect(actions.ensureValidActiveRouterProfile).toHaveBeenCalledWith(ctx);
    expect(actions.persistState).toHaveBeenCalledOnce();
    expect(actions.updateStatus).toHaveBeenCalledWith(ctx);
    expect(lastNotice()[0]).toContain('Profiles: balanced, cheap');
  });
});

describe('/router mode', () => {
  it('sets and clears the session override and reports the source', async () => {
    const { run, lastNotice, state, actions } = setup((s) => {
      s.currentConfig.projectMode = 'quality';
    });
    await run('mode');
    expect(lastNotice()).toEqual(['Mode: quality (project)', 'info']);
    await run('mode COST');
    expect(state.modeOverride).toBe('cost');
    expect(lastNotice()[0]).toBe(
      'Mode: cost (session) · applies from the next request',
    );
    expect(actions.persistState).toHaveBeenCalled();
    await run('mode default');
    expect(state.modeOverride).toBeUndefined();
    expect(lastNotice()[0]).toBe(
      'Mode: quality (project) · applies from the next request',
    );
  });

  it('falls back to the profile mode, then balanced', async () => {
    const { run, lastNotice, state } = setup();
    await run('mode');
    expect(lastNotice()[0]).toBe('Mode: balanced (default)');
    const profile = state.currentConfig.profiles.balanced;
    if (profile) profile.mode = 'cost';
    await run('mode');
    expect(lastNotice()[0]).toBe('Mode: cost (profile)');
  });

  it.each([
    [
      'pin',
      (s: MutableCommandState) => (s.pinnedTierByProfile.balanced = 'high'),
      ' · bypassed by pin',
    ],
    [
      'effort override',
      (s: MutableCommandState) =>
        (s.thinkingByProfile.balanced = { high: 'low' }),
      ' · bypassed at high by effort override',
    ],
    [
      'Settings save with no effort',
      (s: MutableCommandState) => (s.thinkingByProfile.balanced = {}),
      '',
    ],
  ])('shows whether a %s bypasses the mode', async (_name, mutate, suffix) => {
    const { run, lastNotice } = setup((s) => {
      mutate(s);
    });
    await run('mode');
    expect(lastNotice()[0]).toBe(`Mode: balanced (default)${suffix}`);
  });

  it.each(['mode thrifty', 'mode cost quality'])(
    'rejects %s with usage',
    async (args) => {
      const { run, lastNotice, state } = setup();
      await run(args);
      expect(lastNotice()).toEqual([
        'Usage: /router mode [cost|balanced|quality|default]',
        'error',
      ]);
      expect(state.modeOverride).toBeUndefined();
    },
  );

  it('completes mode values', () => {
    const { cmd } = setup();
    expect(cmd.complete('mode ')).toEqual([
      'mode cost',
      'mode balanced',
      'mode quality',
      'mode default',
    ]);
    expect(cmd.complete('mode q')).toEqual(['mode quality']);
  });

  it('shows the mode in short status', async () => {
    const { run, lastNotice } = setup((s) => {
      s.modeOverride = 'cost';
    });
    await run('status');
    expect(lastNotice()[0]).toContain(
      'Mode: cost (session) · activity routing: on · preset',
    );
  });
});

describe('runtime commands', () => {
  it('completes runtime verbs and their arguments, including clears', () => {
    const { cmd } = setup();
    expect(cmd.complete('engine ')).toEqual([
      'engine table',
      'engine shadow',
      'engine auto',
      'engine default',
    ]);
    expect(cmd.complete('engine s')).toEqual(['engine shadow']);
    expect(cmd.complete('effort ')).toEqual([
      'effort up',
      'effort down',
      'effort cancel',
    ]);
    expect(cmd.complete('cache ')).toEqual(['cache reset']);
    expect(cmd.complete('replay ')).toEqual(['replay export']);
    expect(cmd.complete('replay export ')).toBeNull();
    expect(cmd.complete('holds ')).toBeNull();
  });

  it('sets and clears the session engine and queue without persisting them', async () => {
    const s = setup();
    await s.run('engine');
    expect(s.lastNotice()).toEqual(['Engine: table (default)', 'info']);
    required(s.state.currentConfig.profiles.balanced).engine = 'shadow';
    await s.run('engine AUTO');
    expect(s.lastNotice()).toEqual(['Engine: auto (session)', 'info']);
    await s.run('engine default');
    expect(s.lastNotice()).toEqual(['Engine: shadow (profile)', 'info']);
    await s.run('effort up');
    await s.run('effort down');
    await s.run('effort');
    expect(s.lastNotice()).toEqual(['Queued effort: down', 'info']);
    await s.run('effort cancel');
    expect(s.state.queuedEffort).toBeUndefined();
    await s.run('cache reset');
    expect(s.runtime.resetCache).toHaveBeenCalledOnce();
    expect(s.lastNotice()[0]).toMatch(
      /Provider caches, retained history and holds are unchanged/,
    );
    expect(s.actions.persistState).not.toHaveBeenCalled();
  });

  it.each([
    'engine legacy',
    'engine shadow auto',
    'effort auto',
    'effort up down',
    'cache clear',
    'cache reset x',
    'decisions extra',
    'holds reset',
    'evidence secret',
    'candidates now',
    'replay',
    'replay export',
    'replay export a b',
    'replay export bad\0path',
    'replay overwrite file',
  ])('rejects %s without invoking runtime actions', async (args) => {
    const s = setup();
    await s.run(args);
    expect(s.lastNotice()).toEqual([
      expect.stringMatching(/^Usage: \/router/),
      'error',
    ]);
    for (const action of Object.values(s.runtime))
      expect(action).not.toHaveBeenCalled();
  });

  it('reports unavailable runtime controls and never echoes a replay path or thrown provider detail', async () => {
    const s = setup();
    s.runtime.setEngine.mockReturnValueOnce(false);
    s.runtime.setEffort.mockReturnValueOnce(false);
    s.runtime.resetCache.mockReturnValueOnce(false);
    s.runtime.exportReplay.mockImplementationOnce(() => {
      throw new Error('PRIVATE-provider');
    });
    for (const command of [
      'engine auto',
      'effort up',
      'cache reset',
      'replay export PRIVATE-file',
    ]) {
      await s.run(command);
      expect(s.lastNotice()[1]).toBe('error');
    }
    await s.run('replay export PRIVATE-file');
    expect(s.lastNotice()).toEqual([
      'Exported 1 router replay capture.',
      'info',
    ]);
    expect(JSON.stringify(s.ctx.ui.notify.mock.calls)).not.toContain('PRIVATE');
  });

  it('distinguishes held models from shared quota and unverified scopes', async () => {
    const s = setup();
    const config = s.state.currentConfig;
    config.models = {
      alias: { model: 'openai/gpt-4o', quotaGroup: 'PRIVATE-plan' },
    };
    const holds = createProviderHolds(() => 1000);
    holds.record(config, 'alias', { kind: 'capacity' });
    holds.record(config, 'openai/gpt-4o-mini', { kind: 'capacity' });
    holds.record(config, 'alias', { kind: 'billing', shared: true });
    holds.record(config, 'PRIVATE-unknown-alias', { kind: 'capacity' });
    holds.record(config, 'test/PRIVATE\ncontrol', { kind: 'capacity' });
    s.state.activeHolds = holds.activeHolds();
    await s.run('holds');
    const [text] = s.lastNotice();
    expect(text).toContain('openai/gpt-4o · capacity · cooling down');
    expect(text).toContain('openai/gpt-4o-mini · capacity · cooling down');
    expect(text).toContain('Shared quota · billing · billing blocked');
    expect(text).not.toMatch(/PRIVATE|alias/);
  });

  it('does not persist transient TUI output, including holds without group names or a finite reset', async () => {
    const s = setup();
    Object.assign(s.ctx, { mode: 'tui' });
    s.state.debugHistory = [];
    for (const topic of [
      'decisions',
      'candidates',
      'evidence',
      'cache',
      'holds',
    ]) {
      await s.run(topic);
      expect(s.lastNotice()[0]).toMatch(/No (retained|current|active)/);
    }
    s.state.activeHolds = [
      {
        kind: 'billing',
        scope: 'PRIVATE/group',
        until: Infinity,
        resetKnown: false,
        streak: 1,
      },
    ];
    await s.run('holds');
    expect(s.lastNotice()[0]).toContain('billing blocked');
    expect(s.lastNotice()[0]).not.toContain('PRIVATE');
    s.state.debugHistory = Array.from({ length: 50 }, (_, timestamp) => ({
      ...decision,
      timestamp,
    }));
    await s.run('decisions');
    expect(s.lastNotice()[0]).toContain('more lines · see /router usage');
    expect(s.pi.sendMessage).not.toHaveBeenCalled();
    expect(s.pi.appendEntry).not.toHaveBeenCalled();
  });

  it.each(['print', 'json'])(
    'keeps %s diagnostics off the session and model context',
    async (mode) => {
      const s = setup();
      Object.assign(s.ctx, { mode });
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        await s.run('engine shadow');
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining('Engine: shadow'),
        );
        await s.run('decisions');
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining('Router decisions'),
        );
        expect(s.pi.sendMessage).not.toHaveBeenCalled();
        expect(s.pi.appendEntry).not.toHaveBeenCalled();
      } finally {
        stderr.mockRestore();
      }
    },
  );
});
