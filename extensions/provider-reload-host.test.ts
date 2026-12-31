import {
  mkdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type Context,
  createAssistantMessageEventStream,
  InMemoryCredentialStore,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  type SessionStartEvent,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import routerExtension from './index';
import { events, message, model, required } from './test/fixtures';
import { tempDirectory } from './test/temp-directory';
import type { RawRouterConfig } from './types';

const fixture = async ({
  capacityProbe = false,
  compact = capacityProbe,
  declarations,
  targets,
  physicalStartReason,
  physicalFresh = false,
  persistent = false,
  reopen,
}: {
  capacityProbe?: boolean;
  compact?: boolean;
  declarations?: RawRouterConfig;
  targets?: ReturnType<typeof model>[];
  physicalStartReason?: SessionStartEvent['reason'];
  physicalFresh?: boolean;
  persistent?: boolean;
  reopen?: { file: string; reason: 'startup' | 'resume'; explicit: boolean };
} = {}) => {
  const resumedManager = reopen ? SessionManager.open(reopen.file) : undefined;
  const cwd = resumedManager?.getCwd() ?? tempDirectory();
  const config = join(cwd, 'model-router.json');
  writeFileSync(
    config,
    JSON.stringify(
      declarations ?? {
        ...(capacityProbe
          ? {
              models: {
                compact: {
                  model: 'fixture/backup',
                  contextWindow: 4096,
                  maxTokens: 768,
                },
              },
            }
          : {}),
        profiles: {
          auto: capacityProbe
            ? {
                medium: { model: 'fixture/base', fallbacks: ['compact'] },
              }
            : {
                // Keep the Router's advertised capabilities identical when only
                // base is retired: these tests are not registration replacement.
                medium: {
                  model: 'fixture/base',
                  fallbacks: ['fixture/backup'],
                  contextWindow: 8192,
                  maxTokens: 1024,
                },
                high: { model: 'fixture/backup' },
              },
        },
      },
    ),
  );
  vi.stubEnv('PI_OFFLINE', '1');
  vi.stubEnv('PI_CODING_AGENT_DIR', cwd);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(cwd, 'catalog.json'),
    refreshOnCreate: false,
  });
  const ready = Promise.withResolvers<void>();
  const backend = createAssistantMessageEventStream();
  const generate = vi.fn(
    (
      target: ReturnType<typeof model>,
      _context: Context,
      _options?: SimpleStreamOptions,
    ) => {
      if (generate.mock.calls.length === 1) {
        ready.resolve();
        return backend;
      }
      return events({
        type: 'done',
        reason: 'stop',
        message: message({
          provider: target.provider,
          model: target.id,
          api: target.api,
        }),
      });
    },
  );
  const register = (
    ids = ['base', 'backup'],
    baseUrl = 'https://fixture.invalid',
  ) =>
    runtime.registerProvider('fixture', {
      api: 'fixture-chat',
      baseUrl,
      apiKey: 'synthetic-only',
      models:
        targets ??
        ids.map((id) =>
          model(id, {
            provider: 'fixture',
            api: 'fixture-chat',
            baseUrl,
            ...(capacityProbe && id === 'base'
              ? { contextWindow: 32_768, maxTokens: 4096 }
              : {}),
            ...(capacityProbe && id === 'backup'
              ? { thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } }
              : {}),
          }),
        ),
      streamSimple: generate,
    });
  register();
  const settingsManager = SettingsManager.inMemory({
    compaction: {
      enabled: compact,
      reserveTokens: 1024,
      keepRecentTokens: 512,
    },
    retry: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      routerExtension,
      (pi) => {
        if (capacityProbe)
          pi.on('session_before_compact', ({ preparation }) => ({
            compaction: {
              summary: 'Synthetic summary',
              firstKeptEntryId: preparation.firstKeptEntryId,
              tokensBefore: preparation.tokensBefore,
            },
          }));
      },
    ],
  });
  await loader.reload();
  const manager =
    resumedManager ??
    (persistent
      ? SessionManager.create(cwd, cwd)
      : SessionManager.inMemory(cwd));
  if (physicalStartReason)
    manager.appendCustomEntry('router-state', {
      ownerSessionId: manager.getSessionId(),
      enabled: true,
      selectedProfile: 'auto',
      timestamp: Date.now(),
    });
  if (capacityProbe)
    for (const [letter, size] of [
      ['x', 16_000],
      ['y', 16_000],
      ['z', 1000],
    ] as const) {
      manager.appendMessage({
        role: 'user',
        content: letter.repeat(size),
        timestamp: Date.now(),
      });
      manager.appendMessage(
        message({
          provider: 'fixture',
          model: 'base',
          api: 'fixture-chat',
          timestamp: Date.now(),
          usage: { ...message().usage, input: 8500, totalTokens: 8501 },
        }),
      );
    }
  const reason = reopen?.reason ?? physicalStartReason;
  const initialModel =
    physicalStartReason || physicalFresh || reopen?.explicit
      ? required(runtime.getModel('fixture', 'backup'))
      : reopen
        ? undefined
        : model('auto', { provider: 'router', api: 'router-local-api' });
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    resourceLoader: loader,
    modelRuntime: runtime,
    settingsManager,
    sessionManager: manager,
    noTools: 'builtin',
    ...(initialModel ? { model: initialModel } : {}),
    ...(reason ? { sessionStartEvent: { type: 'session_start', reason } } : {}),
  });
  const modelBeforeBind = session.model;
  onTestFinished(() => session.dispose());
  await session.bindExtensions({
    mode: 'tui',
    onError: (error) => {
      throw new Error(error.error);
    },
  });
  const reload = async (failure = false) => {
    if (failure) writeFileSync(config, '{ malformed');
    await session.prompt('/router reload');
  };
  const settle = (errorMessage?: string) => {
    const target = required(generate.mock.calls[0]?.[0]);
    const reply = message({
      provider: target.provider,
      model: target.id,
      api: target.api,
    });
    backend.push(
      errorMessage
        ? {
            type: 'error',
            reason: 'error',
            error: { ...reply, content: [], stopReason: 'error', errorMessage },
          }
        : { type: 'done', reason: 'stop', message: reply },
    );
    backend.end();
  };
  return {
    cwd,
    manager,
    session,
    runtime,
    modelBeforeBind,
    register,
    reload,
    settle,
    ready: ready.promise,
    calls: () => generate.mock.calls.map(([target]) => target.id),
    delegatedContext: () => generate.mock.calls.at(-1)?.[1],
    delegatedOptions: () => generate.mock.calls.at(-1)?.[2],
  };
};

it('keeps a fresh SDK child on its creator-selected physical model', async () => {
  const s = await fixture({ physicalFresh: true });
  const first = s.session.prompt('child request');
  await s.ready;
  s.settle();
  await first;
  expect(s.session.model).toMatchObject({ provider: 'fixture', id: 'backup' });
  expect(s.calls()).toEqual(['backup']);
});

it.each([
  ['startup', 'restore'],
  ['resume', 'restore'],
  ['startup', 'sdk'],
  ['resume', 'sdk'],
  ['startup', 'manual'],
  ['resume', 'manual'],
] as const)(
  'reopens a real routed reply on %s with selection %s',
  async (reason, selection) => {
    const s = await fixture({ persistent: true });
    const first = s.session.prompt('routed request');
    await s.ready;
    s.settle();
    await first;
    if (selection === 'manual')
      await s.session.setModel(required(s.runtime.getModel('fixture', 'base')));
    const file = required(s.manager.getSessionFile());
    s.session.dispose();
    const resumed = await fixture({
      reopen: { file, reason, explicit: selection === 'sdk' },
    });
    const physical = {
      provider: 'fixture',
      id: selection === 'sdk' ? 'backup' : 'base',
    };
    expect(resumed.modelBeforeBind).toMatchObject(physical);
    const selected =
      selection === 'restore' ? { provider: 'router', id: 'auto' } : physical;
    expect(resumed.session.model).toMatchObject(selected);
    const next = resumed.session.prompt('maxthink after reopening');
    await resumed.ready;
    resumed.settle();
    await next;
    expect(resumed.session.model).toMatchObject(selected);
    expect(resumed.calls()).toEqual([
      selection === 'manual' ? 'base' : 'backup',
    ]);
  },
);

it.each(['startup', 'resume'] as const)(
  'keeps the SDK-selected physical model on %s despite saved router state',
  async (physicalStartReason) => {
    const s = await fixture({ physicalStartReason });
    expect(s.session.model).toMatchObject({
      provider: 'fixture',
      id: 'backup',
    });
    const first = s.session.prompt('physical request');
    await s.ready;
    s.settle();
    await first;

    await s.session.reload();
    await s.session.prompt('after native reload');
    expect(s.session.model).toMatchObject({
      provider: 'fixture',
      id: 'backup',
    });
    await s.session.setModel(required(s.runtime.getModel('router', 'auto')));
    await s.session.prompt('after selecting router');
    await s.session.setModel(required(s.runtime.getModel('fixture', 'backup')));
    await s.session.prompt('after selecting a physical model');
    expect(s.session.model).toMatchObject({
      provider: 'fixture',
      id: 'backup',
    });
    expect(s.calls()).toEqual(['backup', 'backup', 'base', 'backup']);
  },
);

it.each([
  ['retirement', 'failed'],
  ['retirement', 'unchanged'],
  ['endpoint replacement', 'failed'],
  ['endpoint replacement', 'unchanged'],
])(
  'continues an eligible fallback without transferring a hold after primary %s and %s reload',
  async (change, reload) => {
    const s = await fixture();
    const pending = s.session.prompt('first request');
    await s.ready;
    const previous = s.runtime.getModel('fixture', 'base')?.baseUrl;
    s.register(
      change === 'retirement' ? ['backup'] : undefined,
      change === 'endpoint replacement'
        ? 'https://replacement.invalid'
        : undefined,
    );
    expect(s.runtime.getModel('fixture', 'base')?.baseUrl).not.toBe(previous);
    await s.reload(reload === 'failed');
    s.settle('429 {"code":"subscription_sharing_usage_limit_exceeded"}');
    await pending;
    expect(s.manager.buildSessionContext().messages.at(-1)).toMatchObject({
      model: 'backup',
      stopReason: 'stop',
    });
    expect(s.calls()).toEqual(['base', 'backup']);
    if (change === 'retirement') s.register();
    await s.session.prompt('new request');
    expect(s.calls()).toEqual(['base', 'backup', 'base']);
    expect(JSON.stringify(s.manager.getBranch())).not.toMatch(
      /fixture\.invalid|replacement\.invalid/,
    );
  },
);

it('keeps the last config while a linked config directory is unresolved but accepts a missing file in the live directory', async () => {
  const s = await fixture();
  const target = join(s.cwd, 'target');
  const offline = join(s.cwd, 'offline');
  const config = join(target, 'model-router.json');
  mkdirSync(target);
  symlinkSync(target, join(s.cwd, '.pi'));
  writeFileSync(config, '{"mode":"cost"}');
  await s.reload();
  renameSync(target, offline);
  await s.reload();
  const pending = s.session.prompt('during missing dir');
  await s.ready;
  s.settle();
  await pending;
  const lastState = () =>
    s.manager
      .getBranch()
      .findLast(
        (entry) =>
          entry.type === 'custom' && entry.customType === 'router-state',
      );
  expect(lastState()).toMatchObject({
    data: { lastDecision: { mode: 'cost' } },
  });

  renameSync(offline, target);
  unlinkSync(config);
  await s.reload();
  await s.session.prompt('after intentional deletion');
  expect(lastState()).toMatchObject({
    data: { lastDecision: { mode: 'balanced' } },
  });
});

it.each([true, false])(
  'uses the live fallback capacity with Pi auto-compaction %s',
  async (compact) => {
    const s = await fixture({ capacityProbe: true, compact });
    expect(s.session.model).toMatchObject({
      contextWindow: 32_768,
      maxTokens: 4096,
    });
    s.register(['backup']);
    await s.reload();
    const pending = s.session.prompt('new request');
    await s.ready;
    const compactionBeforeDispatch = s.manager
      .getBranch()
      .find((entry) => entry.type === 'compaction');
    s.settle();
    await pending;
    if (compact)
      expect(compactionBeforeDispatch).toMatchObject({
        summary: 'Synthetic summary',
      });
    else expect(compactionBeforeDispatch).toBeUndefined();
    expect(s.session.model).toMatchObject({
      contextWindow: 8192,
      maxTokens: 1024,
      reasoning: true,
      thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    });
    expect(s.calls()).toEqual(['backup']);
    const delegated = JSON.stringify(s.delegatedContext()?.messages);
    expect(delegated).toContain('new request');
    expect(delegated?.includes('x'.repeat(16_000))).toBe(false);
  },
);

const physical = (id: string, overrides?: Parameters<typeof model>[1]) =>
  model(id, { provider: 'fixture', api: 'fixture-chat', ...overrides });

it.each([
  {
    name: 'built-in generic mode when activity routing is off',
    declarations: {
      activityRouting: 'off',
      profiles: {
        auto: {
          mode: 'quality',
          medium: { model: 'fixture/gpt-6.1-terra', thinking: 'medium' },
        },
      },
    },
    targets: [
      physical('gpt-6.1-terra'),
      physical('gpt-6.2-sol', {
        contextWindow: 65_536,
        maxTokens: 4096,
        thinkingLevelMap: { xhigh: 'xhigh' },
      }),
    ],
    delegate: 'gpt-6.2-sol',
    advertised: {
      contextWindow: 65_536,
      maxTokens: 4096,
      thinkingLevelMap: { xhigh: 'xhigh' },
    },
  },
  {
    name: 'ineligible private fallback behind an unavailable preferred primary',
    declarations: {
      profiles: {
        auto: {
          mode: 'quality',
          activityPreset: 'off',
          medium: {
            model: 'fixture/base',
            modeRoutes: {
              quality: {
                model: 'fixture/missing',
                fallbacks: ['fixture/wide'],
              },
            },
          },
        },
      },
    },
    targets: [
      physical('base'),
      physical('wide', { contextWindow: 65_536, maxTokens: 4096 }),
    ],
    delegate: 'base',
    advertised: { contextWindow: 8192, maxTokens: 1024 },
  },
  {
    name: 'explicit alias limits equal to the numerical defaults',
    declarations: {
      models: {
        declared: {
          model: 'fixture/wide',
          contextWindow: 128_000,
          maxTokens: 16_384,
        },
      },
      profiles: {
        auto: {
          activityPreset: 'off',
          micro: { model: 'fixture/base' },
          medium: { model: 'declared' },
        },
      },
    },
    targets: [
      physical('base'),
      physical('wide', { contextWindow: 0, maxTokens: 0 }),
    ],
    delegate: 'wide',
    advertised: { contextWindow: 128_000, maxTokens: 16_384 },
  },
])(
  'advertises the SDK dispatch envelope for $name',
  async ({ declarations, targets, delegate, advertised }) => {
    const s = await fixture({ declarations, targets });
    const logical = s.session.model;
    const pending = s.session.prompt('fixture request');
    await s.ready;
    s.settle();
    await pending;
    expect(s.calls()).toEqual([delegate]);
    expect(logical).toMatchObject(advertised);
  },
);

const user = (content: string) => ({
  role: 'user' as const,
  content,
  timestamp: 1,
});

it.each([
  { requested: 4096, physicalLimit: 1024, delegated: 1024 },
  { requested: 512, physicalLimit: 1024, delegated: 512 },
  { requested: 4096, physicalLimit: 0, delegated: 4096 },
  { requested: undefined, physicalLimit: 1024, delegated: undefined },
])(
  'bounds explicit output $requested against a physical limit of $physicalLimit',
  async ({ requested, physicalLimit, delegated }) => {
    const s = await fixture({
      declarations: {
        profiles: {
          auto: {
            medium: { model: 'fixture/base', fallbacks: ['fixture/wide'] },
          },
        },
      },
      targets: [
        physical('base', { maxTokens: physicalLimit }),
        physical('wide', {
          contextWindow: 16_384,
          maxTokens: 4096,
        }),
      ],
    });
    const advertised = required(s.runtime.getModel('router', 'auto'));
    expect(advertised.maxTokens).toBe(4096);
    const pending = s.runtime
      .streamSimple(
        advertised,
        { messages: [user('fixture')] },
        requested === undefined ? undefined : { maxTokens: requested },
      )
      .result();
    await s.ready;
    s.settle();
    expect((await pending).stopReason).toBe('stop');
    expect(s.calls()).toEqual(['base']);
    expect(s.delegatedOptions()?.maxTokens).toBe(delegated);
  },
);

it('clamps again against the fallback actually delegated after a primary failure', async () => {
  const s = await fixture({
    declarations: {
      profiles: {
        auto: {
          medium: { model: 'fixture/base', fallbacks: ['fixture/backup'] },
        },
      },
    },
    targets: [
      physical('base', { maxTokens: 4096 }),
      physical('backup', { maxTokens: 1024 }),
    ],
  });
  const advertised = required(s.runtime.getModel('router', 'auto'));
  const pending = s.runtime
    .streamSimple(
      advertised,
      { messages: [user('fixture')] },
      { maxTokens: advertised.maxTokens },
    )
    .result();
  await s.ready;
  expect(s.delegatedOptions()?.maxTokens).toBe(4096);
  s.settle('503 busy');
  expect(await pending).toMatchObject({ stopReason: 'stop', model: 'backup' });
  expect(s.calls()).toEqual(['base', 'backup']);
  expect(s.delegatedOptions()?.maxTokens).toBe(1024);
});

it.each([true, false])(
  'retains system edits and the active tool chain with a removable old turn: %s',
  async (hasOldTurn) => {
    const active = user(
      hasOldTurn ? 'active user before inline system' : 's'.repeat(38_000),
    );
    const delta = {
      role: 'system' as const,
      content: 'later system delta',
      timestamp: 2,
    };
    const call = message({
      provider: 'fixture',
      model: 'base',
      api: 'fixture-chat',
      stopReason: 'toolUse',
      content: [
        { type: 'toolCall', id: 'current', name: 'inspect', arguments: {} },
      ],
    });
    const tool = {
      role: 'toolResult' as const,
      toolName: 'inspect',
      toolCallId: 'current',
      content: [{ type: 'text' as const, text: 'current tool result' }],
      isError: false,
      timestamp: 3,
    };
    const s = await fixture({
      declarations: {
        profiles: { auto: { medium: { model: 'fixture/base' } } },
      },
      targets: [physical('base')],
    });
    const router = required(s.runtime.getModel('router', 'auto'));
    const pending = s.runtime
      .streamSimple(router, {
        systemPrompt: 'keep system policy',
        messages: [
          ...(hasOldTurn ? [user('x'.repeat(38_000)), message()] : []),
          active,
          delta,
          call,
          tool,
        ],
      })
      .result();
    await s.ready;
    s.settle();
    expect((await pending).stopReason).toBe('stop');
    const messages = required(s.delegatedContext()).messages;
    expect(messages.map(({ role }) => role)).toEqual([
      'system',
      'user',
      'system',
      'assistant',
      'toolResult',
    ]);
    expect(messages.slice(1)).toEqual([active, delta, call, tool]);
  },
);

it.each([
  { selected: 'primary', live: 0, limit: 1024 },
  { selected: 'fallback', live: 0, limit: 1024 },
  { selected: 'primary', live: 2048, limit: 2048 },
])(
  'uses the known live-first limit of the selected $selected with a catalog max of $live',
  async ({ selected, live, limit }) => {
    const s = await fixture({
      declarations: {
        models: { small: { model: 'fixture/base', maxTokens: 1024 } },
        profiles: {
          auto: {
            medium:
              selected === 'primary'
                ? { model: 'small', fallbacks: ['fixture/wide'] }
                : { model: 'fixture/wide', fallbacks: ['small'] },
          },
        },
      },
      targets: [
        physical('base', { maxTokens: live }),
        physical('wide', { maxTokens: 4096 }),
      ],
    });
    const advertised = required(s.runtime.getModel('router', 'auto'));
    expect(advertised.maxTokens).toBe(4096);
    const pending = s.runtime
      .streamSimple(
        advertised,
        { messages: [user('fixture')] },
        { maxTokens: advertised.maxTokens },
      )
      .result();
    await s.ready;
    s.settle(selected === 'fallback' ? '503 busy' : undefined);
    expect(await pending).toMatchObject({ stopReason: 'stop', model: 'base' });
    expect(s.calls()).toEqual(
      selected === 'fallback' ? ['wide', 'base'] : ['base'],
    );
    expect(s.delegatedOptions()?.maxTokens).toBe(limit);
  },
);

it.each([true, false])(
  'advertises and dispatches a virtual fallback only when eligible with own-history metadata %s',
  async (isolated) => {
    const s = await fixture({
      declarations: {
        ...(isolated
          ? {
              models: {
                unrelated: {
                  model: 'fixture/unrelated',
                  requiresOwnHistory: true,
                },
              },
            }
          : {}),
        profiles: {
          auto: {
            medium: {
              model: 'fixture/base',
              fallbacks: ['fixture/virtual-wide'],
            },
          },
        },
      },
      targets: [
        physical('base'),
        physical('wide', { contextWindow: 65_536, maxTokens: 4096 }),
      ],
    });
    const route = vi.fn(() => ({
      model: required(s.runtime.getModel('fixture', 'wide')),
      thinkingLevel: 'off' as const,
    }));
    s.runtime.registerVirtualModel({
      provider: 'fixture',
      name: 'virtual wide',
      id: 'virtual-wide',
      contextWindow: 65_536,
      maxTokens: 4096,
      route,
    });
    await s.reload();
    const advertised = required(s.runtime.getModel('router', 'auto'));
    const pending = s.runtime
      .streamSimple(advertised, { messages: [user('test')] })
      .result();
    await s.ready;
    s.settle('503 busy');
    expect((await pending).stopReason).toBe(isolated ? 'error' : 'stop');
    expect(advertised).toMatchObject({
      contextWindow: isolated ? 8192 : 65_536,
      maxTokens: isolated ? 1024 : 4096,
    });
    expect(s.calls()).toEqual(isolated ? ['base'] : ['base', 'wide']);
    expect(route).toHaveBeenCalledTimes(isolated ? 0 : 1);
  },
);
