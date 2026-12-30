import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  type Context,
  createAssistantMessageEventStream,
  isContextOverflow,
  isRetryableAssistantError,
  normalizeContext,
} from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
} from '@earendil-works/pi-coding-agent';
import type { TUI } from '@earendil-works/pi-tui';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as commands from './commands';
import routerExtension from './index';
import { routerReplay } from './observability/replay';
import { isRouterPersistedState } from './state';
import {
  done,
  events,
  failure,
  message,
  model,
  required,
  typeSafeClassifierRegistry,
} from './test/fixtures';
import { classifierResponse } from './test/provider-harness';
import { tempDirectory } from './test/temp-directory';
import type { RawRouterConfig, RouterUIAdapters } from './types';
import * as ui from './ui';
import type { RouterUIInspector } from './ui/inspector';

const stateMocks = vi.hoisted(() => ({
  advisors: {} as Pick<RawRouterConfig, 'advisor'>,
  removeBalancedProfile: false,
  useConfigFiles: false,
  loadLastRouterProfile: vi.fn(),
  saveLastRouterProfile: vi.fn(),
}));

vi.mock('./state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./state')>()),
  loadLastRouterProfile: stateMocks.loadLastRouterProfile,
  saveLastRouterProfile: stateMocks.saveLastRouterProfile,
}));

vi.mock('./config', async (importOriginal) => {
  const configModule = await importOriginal<typeof import('./config')>();
  return {
    ...configModule,
    loadRouterConfig: (cwd: string) => {
      if (stateMocks.useConfigFiles) return configModule.loadRouterConfig(cwd);
      return configModule.normalizeConfig({
        ...stateMocks.advisors,
        profiles: {
          ...(stateMocks.removeBalancedProfile
            ? {}
            : {
                balanced: {
                  advisor: { models: ['typesafe/jev-latest'] },
                  high: { model: 'openai/gpt-4o' },
                  medium: { model: 'openai/gpt-4o-mini' },
                  micro: { model: 'openai/tiny', thinking: 'off' },
                },
              }),
          alternate: {
            high: { model: 'anthropic/claude-opus-4' },
            medium: { model: 'anthropic/claude-sonnet-4' },
          },
        },
      });
    },
  };
});

describe('index.ts (orchestrator)', () => {
  type EventHandler = (
    event: Record<string, unknown>,
    ctx: ReturnType<typeof buildMockCtx>,
  ) => unknown;
  let mockPi: ReturnType<typeof buildMockPi>;
  let eventListeners: Record<string, EventHandler[]> = {};
  const handlersFor = (event: string): EventHandler[] => {
    const handlers = eventListeners[event];
    if (!handlers) throw new Error(`Missing ${event} handler`);
    return handlers;
  };

  const buildMockPi = () => {
    const api = {
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      registerEntryRenderer: vi.fn(),
      setModel: vi.fn().mockResolvedValue(true),
      setThinkingLevel: vi.fn(),
      getThinkingLevel: vi.fn<() => ThinkingLevel>(() => 'medium'),
      appendEntry: vi.fn(),
      on: vi.fn().mockImplementation((event: string, handler: EventHandler) => {
        eventListeners[event] ??= [];
        eventListeners[event].push(handler);
      }),
    };
    return api as typeof api & ExtensionAPI;
  };

  beforeEach(() => {
    eventListeners = {};
    stateMocks.advisors = {};
    stateMocks.removeBalancedProfile = false;
    stateMocks.useConfigFiles = false;
    stateMocks.loadLastRouterProfile.mockReset();
    stateMocks.loadLastRouterProfile.mockReturnValue(undefined);
    stateMocks.saveLastRouterProfile.mockReset();
    stateMocks.saveLastRouterProfile.mockReturnValue(true);
    mockPi = buildMockPi();
  });

  const buildMockCtx = () => ({
    mode: 'tui',
    cwd: '/mock/cwd',
    modelRegistry: {
      ...typeSafeClassifierRegistry(),
      find: vi
        .fn()
        .mockImplementation((provider: string, id: string) =>
          model(id, { provider }),
        ),
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'key' }),
    },
    model: { provider: 'router', id: 'balanced' },
    sessionManager: {
      getBranch: () => [] as unknown[],
    },
    ui: {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      setHiddenThinkingLabel: vi.fn(),
      theme: { fg: (_color: string, text: string) => text },
      notify: vi.fn(),
    },
  });

  const notifyDiagnostics = async (ctx: ReturnType<typeof buildMockCtx>) => {
    const command = mockPi.registerCommand.mock.calls.find(
      ([name]) => name === 'router',
    )?.[1] as Parameters<ExtensionAPI['registerCommand']>[1] | undefined;
    if (!command) throw new Error('Missing router command');
    for (const args of ['status', 'log'])
      await command.handler(args, ctx as unknown as ExtensionCommandContext);
    expect(ctx.ui.notify).toHaveBeenCalled();
  };

  it.each(['steering', 'follow-up'])(
    'activates queued Settings mode only when a %s user message is consumed',
    async (kind) => {
      routerExtension(mockPi);
      const ctx = buildMockCtx();
      Object.assign(ctx.sessionManager, { getSessionId: () => 'owner' });
      for (const handler of handlersFor('session_start'))
        await handler({ reason: 'new' }, ctx);
      let adapters: RouterUIAdapters | undefined;
      const inspector = vi
        .spyOn(ui, 'openRouterInspector')
        .mockImplementation(async (_context, runtime) => {
          adapters = runtime;
          expect(
            await runtime.applyControls({
              profile: 'balanced',
              action: 'apply',
              changes: [{ key: 'mode', before: undefined, after: 'cost' }],
            }),
          ).toBe('applied');
          return undefined;
        });
      try {
        const command = mockPi.registerCommand.mock.calls.find(
          ([name]) => name === 'router',
        )?.[1];
        if (!command) throw new Error('Missing router command');
        await command.handler(
          'settings',
          ctx as unknown as ExtensionCommandContext,
        );
        if (!adapters) throw new Error('Missing UI adapter');
        const emit = async (event: string, data: Record<string, unknown>) => {
          for (const handler of eventListeners[event] ?? [])
            await handler(data, ctx);
        };
        await emit('input', {
          text: 'queued goal',
          source: 'interactive',
          streamingBehavior: kind === 'steering' ? 'steer' : 'followUp',
        });
        await emit('before_agent_start', {
          messageType: 'custom',
          message: { role: 'custom', content: 'Custom extension turn' },
        });
        await emit('message_end', {
          message: { role: 'custom', content: 'Custom extension turn' },
        });
        await emit('message_end', { message: message() });
        await emit('message_end', {
          message: {
            role: 'toolResult',
            toolCallId: 'tool',
            toolName: 'bash',
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            timestamp: 1,
          },
        });
        expect(adapters.getSnapshot().mode.mode).toBe('balanced');
        expect(adapters.getSnapshot().pendingControls?.mode).toBe('cost');
        const foreign = buildMockCtx();
        Object.assign(foreign.sessionManager, {
          getSessionId: () => 'foreign',
        });
        for (const handler of eventListeners.message_end ?? [])
          await handler(
            {
              message: {
                role: 'user',
                content: 'Foreign owner goal',
                timestamp: 2,
              },
            },
            foreign,
          );
        expect(adapters.getSnapshot().mode.mode).toBe('balanced');
        expect(adapters.getSnapshot().pendingControls?.mode).toBe('cost');
        await emit('message_end', {
          message: { role: 'user', content: `${kind} goal`, timestamp: 2 },
        });
        expect(adapters.getSnapshot().mode).toEqual({
          mode: 'cost',
          source: 'session',
        });
        expect(adapters.getSnapshot().pendingControls).toBeUndefined();
        expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
          modeOverride: 'cost',
        });
      } finally {
        inspector.mockRestore();
      }
    },
  );

  it('keeps an in-flight response and its cost when the selected model leaves the router', async () => {
    routerExtension(mockPi);
    const ctx = buildMockCtx();
    const backend = createAssistantMessageEventStream();
    const completed = message({ provider: 'openai', model: 'gpt-4o-mini' });
    completed.usage.cost.total = 0.25;
    const delegate = vi.fn<ExtensionContext['modelRegistry']['streamSimple']>(
      () => backend,
    );
    Object.assign(ctx.modelRegistry, { streamSimple: delegate });
    for (const handler of handlersFor('session_start'))
      await handler({ reason: 'new' }, ctx);
    const provider = mockPi.registerProvider.mock.calls.at(-1)?.[1];
    const stream = provider?.streamSimple?.(
      model('balanced', { provider: 'router' }),
      normalizeContext({
        messages: [{ role: 'user', content: 'Work', timestamp: 1 }],
      }),
    );
    if (!stream) throw new Error('Missing registered stream');
    const response = stream.result();
    await vi.waitFor(() => expect(delegate).toHaveBeenCalledOnce());
    const signal = delegate.mock.calls[0]?.[2]?.signal;
    backend.push({ type: 'start', partial: completed });
    backend.push({
      type: 'text_delta',
      contentIndex: 0,
      delta: 'partial',
      partial: completed,
    });
    for (const handler of handlersFor('model_select'))
      await handler({ model: model('other', { provider: 'openai' }) }, ctx);
    expect(signal?.aborted).not.toBe(true);
    backend.push({ type: 'done', reason: 'stop', message: completed });
    backend.end();
    expect((await response).stopReason).toBe('stop');
    expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
      enabled: false,
      accumulatedCost: 0.25,
    });
  });

  it.each([false, true])(
    'activates route edits and refreshes logical capabilities unless conflict=%s',
    async (conflict) => {
      routerExtension(mockPi);
      const ctx = buildMockCtx();
      Object.assign(ctx, { model: model('balanced', { provider: 'router' }) });
      const large = model('large', {
        provider: 'openai',
        contextWindow: 1_000_000,
        maxTokens: 16384,
        thinkingLevelMap: { xhigh: 'xhigh' },
      });
      let visible = true;
      Object.assign(ctx.modelRegistry, {
        getModelsOfType: (type: string) =>
          type === 'chat' && visible ? [large] : [],
      });
      ctx.modelRegistry.find.mockImplementation(
        (provider: string, id: string) => {
          if (provider !== 'router')
            return id === 'large' ? large : model(id, { provider });
          const config: Parameters<ExtensionAPI['registerProvider']>[1] =
            mockPi.registerProvider.mock.calls.at(-1)?.[1];
          const definition = config?.models?.find((entry) => entry.id === id);
          if (
            definition &&
            (definition.type === undefined || definition.type === 'chat')
          )
            return model(id, {
              provider,
              contextWindow: definition.contextWindow ?? 8192,
              maxTokens: definition.maxTokens ?? 1024,
              reasoning: definition.reasoning ?? true,
              ...(definition.thinkingLevelMap
                ? { thinkingLevelMap: definition.thinkingLevelMap }
                : {}),
            });
          return model(id, { provider });
        },
      );
      for (const handler of handlersFor('session_start'))
        await handler({ reason: 'new' }, ctx);
      const inspector = vi
        .spyOn(ui, 'openRouterInspector')
        .mockImplementation(async (_context, adapters) => {
          const cell = adapters
            .getSnapshot()
            .routeCells.find(
              (c) => c.activity === 'code' && c.tier === 'medium',
            );
          if (!cell) throw new Error('Missing editable cell');
          expect(
            await adapters.applyRoutes({
              profile: 'balanced',
              changes: [
                {
                  activity: 'code',
                  tier: 'medium',
                  before: cell.current,
                  after: { model: 'openai/large', thinking: 'high' },
                },
              ],
            }),
          ).toBe('applied');
          return undefined;
        });
      try {
        const command = mockPi.registerCommand.mock.calls.find(
          ([name]) => name === 'router',
        )?.[1];
        if (!command) throw new Error('Missing router command');
        await command.handler(
          'settings',
          ctx as unknown as ExtensionCommandContext,
        );
        const registrations = mockPi.registerProvider.mock.calls.length;
        mockPi.setModel.mockClear();
        if (conflict) visible = false;
        mockPi.setModel.mockImplementation(async () => {
          for (const handler of handlersFor('thinking_level_select'))
            await handler({ previousLevel: 'high', level: 'off' }, ctx);
          return true;
        });
        for (const handler of handlersFor('before_agent_start'))
          await handler({}, ctx);
        if (conflict) {
          expect(mockPi.registerProvider.mock.calls).toHaveLength(
            registrations,
          );
          expect(mockPi.setModel).not.toHaveBeenCalled();
          expect(ctx.ui.notify).toHaveBeenCalledWith(
            expect.stringContaining('discarded'),
            'warning',
          );
        } else {
          expect(mockPi.registerProvider.mock.calls).toHaveLength(
            registrations + 1,
          );
          expect(mockPi.setModel).toHaveBeenCalledWith(
            expect.objectContaining({
              provider: 'router',
              id: 'balanced',
              contextWindow: 1_000_000,
            }),
          );
          expect(
            mockPi.appendEntry.mock.calls.at(-1)?.[1].thinkingByProfile,
          ).toEqual({ balanced: {} });
        }
      } finally {
        inspector.mockRestore();
      }
    },
  );

  it('passes only public status fields across the UI boundary', async () => {
    stateMocks.advisors = {
      advisor: {
        enabled: true,
        apiKey: 'private-key-sentinel',
        endpoint: 'https://private-endpoint.example/v1/systemone',
        model: 'typesafe/jev-latest',
        timeoutMs: 750,
        confidenceThreshold: 0.65,
        probabilityThreshold: 0.8,
        maxStateTokens: 3000,
      },
    };
    const status = vi.spyOn(ui, 'updateRouterUIStrip');
    try {
      routerExtension(mockPi);
      const ctx = buildMockCtx();
      for (const handler of handlersFor('session_start'))
        await handler({}, ctx);
      expect(status).toHaveBeenCalled();
      for (const [, projection] of status.mock.calls) {
        expect(projection).toHaveProperty('controls.budget');
        expect(projection).not.toHaveProperty('currentConfig');
        expect(JSON.stringify(projection)).not.toContain(
          'private-key-sentinel',
        );
        expect(JSON.stringify(projection)).not.toContain('private-endpoint');
      }
    } finally {
      status.mockRestore();
    }
  });

  const replayFixture = async (cwd?: string) => {
    const register = vi.spyOn(commands, 'registerCommands');
    routerExtension(mockPi);
    const [, runtime, actions] = required(register.mock.calls[0]);
    register.mockRestore();
    const state = runtime;
    const { exportReplay } = actions;
    const ctx = buildMockCtx();
    if (cwd) ctx.cwd = cwd;
    const native = { owner: 'PRIVATE-owner', branch: ['PRIVATE-root'] };
    Object.assign(ctx.sessionManager, { getSessionId: () => native.owner });
    const prompts = new Map<string, string>();
    ctx.sessionManager.getBranch = () =>
      native.branch.map((id, index) => ({
        type: 'message',
        id,
        message: {
          role: 'user',
          content: prompts.get(id) ?? 'root',
          timestamp: index + 1,
        },
      }));
    const generate = vi.fn<ExtensionContext['modelRegistry']['streamSimple']>(
      () =>
        events({
          type: 'done',
          reason: 'stop',
          message: message({ provider: 'openai', model: 'gpt-4o-mini' }),
        }),
    );
    Object.assign(ctx.modelRegistry, { streamSimple: generate });
    const emit = async (event: string, reason?: string) => {
      for (const handler of handlersFor(event)) await handler({ reason }, ctx);
    };
    await emit('session_start', 'new');
    const command = required(
      mockPi.registerCommand.mock.calls.find(
        ([name]) => name === 'router',
      )?.[1],
    );
    const run = (args: string) =>
      command.handler(args, ctx as unknown as ExtensionCommandContext);
    const append = (content: string, customType?: string) => {
      const entries = ctx.sessionManager.getBranch();
      const timestamp = entries.length + 1;
      const message = { role: 'user' as const, content, timestamp };
      const id = `entry-${timestamp}`;
      const entry = customType
        ? {
            type: 'custom_message',
            id,
            customType,
            content,
            timestamp: new Date(timestamp).toISOString(),
          }
        : { type: 'message', id, message };
      ctx.sessionManager.getBranch = () => [...entries, entry];
      return message;
    };
    const start = (messages: Context['messages'], signal?: AbortSignal) => {
      const provider = required(mockPi.registerProvider.mock.calls.at(-1)?.[1]);
      return required(
        provider.streamSimple?.(
          model('balanced', { provider: 'router' }),
          normalizeContext({ messages }),
          { sessionId: 'PRIVATE-transport', ...(signal ? { signal } : {}) },
        ),
      );
    };
    const dispatch = async (
      messages: Context['messages'],
      signal?: AbortSignal,
    ) => await start(messages, signal).result();
    const send = async (
      content = 'PRIVATE-prompt',
      signal?: AbortSignal,
      duplicate = false,
    ) => {
      if (!duplicate) {
        const id = `PRIVATE-${native.branch.length}`;
        native.branch.push(id);
        prompts.set(id, content);
      }
      return dispatch(
        [{ role: 'user', content, timestamp: native.branch.length }],
        signal,
      );
    };
    const path = join(tempDirectory(), 'replay.json');
    return {
      state,
      ctx,
      generate,
      native,
      send,
      append,
      dispatch,
      start,
      emit,
      run,
      path,
      save: () => exportReplay(ctx as unknown as ExtensionContext, path),
      controls: actions.runtimeActions(ctx as unknown as ExtensionContext),
    };
  };

  it('applies engine commands to production selection without extra Shadow calls and reports bounded evidence', async () => {
    stateMocks.advisors = {
      advisor: { enabled: true, model: 'typesafe/jev-latest' },
    };
    const s = await replayFixture();
    const classify = vi.fn<ExtensionContext['modelRegistry']['classify']>(
      async (target, context) => classifierResponse(target, context, 'medium'),
    );
    s.ctx.modelRegistry.classify = classify;
    s.state.currentConfig.models = {
      tiny: { model: 'openai/tiny', capability: { off: 3 } },
      regular: {
        model: 'openai/gpt-4o-mini',
        evidence: {
          medium: {
            source: 'user',
            date: '2025-01-01',
            score: 1,
            confidence: 0.815,
          },
        },
      },
    };
    s.ctx.modelRegistry.find.mockImplementation((provider, id) =>
      model(id, {
        provider,
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
      }),
    );
    await s.run('log on');
    for (const engine of ['table', 'shadow', 'auto', 'default']) {
      await s.run(`engine ${engine}`);
      await s.send();
      expect(s.state.lastDecision?.engine?.result.engine).toBe(
        engine === 'default' ? 'table' : engine,
      );
      expect(s.generate.mock.calls.at(-1)?.[0].id).toBe(
        engine === 'auto' ? 'tiny' : 'gpt-4o-mini',
      );
      if (engine === 'shadow') {
        const before = mockPi.appendEntry.mock.calls.length;
        await s.run('candidates');
        const notice = () => s.ctx.ui.notify.mock.calls.at(-1)?.[0];
        expect(notice()).toMatch(/Shadow after gates: ranked/);
        expect(notice()).toMatch(/tiny · off .*\$0\.0000.*shadow selected/);
        expect(notice()).not.toMatch(/PRIVATE|primaryId|servedId|scope/);
        await s.run('evidence');
        expect(notice()).toContain('3/3 · declaration');
        expect(notice()).toContain(
          '1/3 · private · effort · user 2025-01-01 · 82% confidence',
        );
        await s.run('cache');
        expect(notice()).toMatch(/2 samples.*0%/);
        expect(notice()).toContain('may overlap');
        await s.run('decisions');
        expect(notice()).toContain('shadow micro · ranked');
        expect(mockPi.appendEntry.mock.calls).toHaveLength(before);
      }
    }
    expect(classify).toHaveBeenCalledTimes(4);
    expect(s.generate).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(mockPi.appendEntry.mock.calls)).not.toMatch(
      /engineOverride|queuedEffort/,
    );
  });

  it('rejects in-flight advice across an engine round-trip, without spending queued effort', async () => {
    stateMocks.advisors = {
      advisor: { enabled: true, model: 'typesafe/jev-latest' },
    };
    const s = await replayFixture();
    s.ctx.modelRegistry.classify = async (target, context) => {
      await s.run('engine auto');
      await s.run('engine default');
      return classifierResponse(target, context, 'medium');
    };
    await s.run('effort down');
    expect((await s.send()).stopReason).toBe('aborted');
    expect(s.generate).not.toHaveBeenCalled();
    expect(s.state.queuedEffort).toBe('down');
  });

  const reloadFixture = async (advisor = false, fallbacks?: string[]) => {
    const cwd = tempDirectory();
    const configPath = join(cwd, 'model-router.json');
    const projectPath = join(cwd, '.pi', 'model-router.json');
    mkdirSync(join(cwd, '.pi'));
    vi.stubEnv('PI_CODING_AGENT_DIR', cwd);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    stateMocks.useConfigFiles = true;
    writeFileSync(
      configPath,
      JSON.stringify({
        ...(advisor
          ? {
              advisor: {
                enabled: true,
                model: 'typesafe/jev-latest',
                reviewEveryRequests: 2,
              },
            }
          : {}),
        profiles: {
          balanced: {
            advisor: { models: ['typesafe/jev-latest'] },
            high: { model: 'openai/gpt-4o' },
            medium: { model: 'openai/gpt-4o-mini', fallbacks },
          },
        },
      }),
    );
    return { ...(await replayFixture(cwd)), configPath, projectPath };
  };

  it.each(['user parse', 'project read'])(
    'invalidates pending advice without losing queued effort on a failed %s reload',
    async (failure) => {
      const s = await reloadFixture(true);
      const release = Promise.withResolvers<void>();
      const classify = vi.fn(s.ctx.modelRegistry.classify);
      classify.mockImplementationOnce(async (target, context) => {
        await release.promise;
        return classifierResponse(target, context, 'high');
      });
      s.ctx.modelRegistry.classify = classify;
      await s.run('effort up');
      const pending = s.send();
      await vi.waitFor(() => expect(classify).toHaveBeenCalledOnce(), {
        interval: 1,
      });
      if (failure === 'user parse') writeFileSync(s.configPath, '{ malformed');
      else mkdirSync(s.projectPath); // A real read error, not a missing optional file.
      try {
        await s.run('reload');
        expect((await pending).stopReason).toBe('aborted');
      } finally {
        release.resolve();
      }
      expect(s.generate).not.toHaveBeenCalled();
      expect(s.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('not reloaded');
      expect(s.state.queuedEffort).toBe('up');
      expect((await s.send('next task')).stopReason).toBe('stop');
      expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe('high');
      expect(s.state.queuedEffort).toBeUndefined();
    },
  );

  it('preserves the active config when a project symlink loses its target, but accepts unlink', async () => {
    const s = await reloadFixture();
    const target = `${s.projectPath}.target`;
    writeFileSync(target, '{"mode":"cost"}');
    symlinkSync(target, s.projectPath);
    await s.run('reload');
    expect(s.state.currentConfig.projectMode).toBe('cost');
    await s.run('effort up');
    unlinkSync(target);
    await s.run('reload');
    expect(s.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('not reloaded');
    expect(s.state.currentConfig.projectMode).toBe('cost');
    expect(s.state.queuedEffort).toBe('up');
    unlinkSync(s.projectPath);
    await s.run('reload');
    expect(s.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('config reloaded');
    expect(s.state.currentConfig.projectMode).toBeUndefined();
    expect(s.state.queuedEffort).toBeUndefined();
  });

  it('recomputes logical capacity and effort on unchanged files and replaces only stale registration metadata', async () => {
    const s = await reloadFixture();
    const registration = (): NonNullable<
      Parameters<ExtensionAPI['registerProvider']>[1]
    > => required(mockPi.registerProvider.mock.calls.at(-1)?.[1]);
    const advertised = () =>
      required(registration().models?.find(({ id }) => id === 'balanced'));
    const initial = registration();
    const before = advertised();
    await s.run('reload');
    expect(registration()).toBe(initial);
    const stream = createAssistantMessageEventStream();
    s.generate.mockReturnValueOnce(stream);
    const pending = s.send();
    await vi.waitFor(() => expect(s.generate).toHaveBeenCalledOnce(), {
      interval: 1,
    });
    s.ctx.modelRegistry.find.mockImplementation(
      (provider: string, id: string) =>
        model(id, {
          provider,
          contextWindow: 500_000,
          maxTokens: 20_000,
          reasoning: false,
        }),
    );
    await s.run('reload');
    const refreshed = registration();
    expect(advertised()).toMatchObject({
      contextWindow: 500_000,
      maxTokens: 20_000,
      reasoning: false,
    });
    expect(before).toMatchObject({ reasoning: true });
    expect(refreshed).not.toBe(initial);
    stream.push({ type: 'done', reason: 'stop', message: toolReply('old') });
    stream.end();
    expect((await pending).stopReason).toBe('aborted');
    await s.run('reload');
    expect(registration()).toBe(refreshed);
    expect((await s.send('next')).stopReason).toBe('stop');
  });

  const delayedReloadFailure = async (fallbacks = ['openai/backup']) => {
    const s = await reloadFixture(false, fallbacks);
    const backend = createAssistantMessageEventStream();
    s.generate.mockReturnValueOnce(backend).mockImplementation((target) =>
      events({
        type: 'done',
        reason: 'stop',
        message: message({ provider: target.provider, model: target.id }),
      }),
    );
    const controller = new AbortController();
    s.native.branch.push('request');
    const stream = s.start(
      [{ role: 'user', content: 'first request', timestamp: 2 }],
      controller.signal,
    );
    const result = stream.result();
    await vi.waitFor(() => expect(s.generate).toHaveBeenCalledOnce(), {
      interval: 1,
    });
    const finish = async (errorMessage: string) => {
      backend.push({
        type: 'error',
        reason: 'error',
        error: message({
          provider: 'openai',
          model: 'gpt-4o-mini',
          stopReason: 'error',
          errorMessage,
        }),
      });
      backend.end();
      return await result;
    };
    return { ...s, backend, controller, finish, stream };
  };

  const billingError = '402 {"code":"billing_hard_limit_reached"}';
  const quotaError = '429 {"code":"subscription_sharing_usage_limit_exceeded"}';

  it.each([
    ['none', billingError, 'billing'],
    ['failed', billingError, 'billing'],
    ['failed', quotaError, 'quota'],
    ['unchanged', billingError, 'billing'],
    ['unchanged', quotaError, 'quota'],
  ])(
    'uses the authorized fallback and records the hold after a %s reload (%s)',
    async (reload, error, kind) => {
      const s = await delayedReloadFailure();
      if (reload === 'failed') writeFileSync(s.projectPath, '{ malformed');
      if (reload !== 'none') await s.run('reload');
      const result = await s.finish(error);
      expect(result.stopReason).toBe('stop');
      expect(result.model).toBe('backup');
      expect(s.state.activeHolds).toMatchObject([
        { kind, scope: 'openai/gpt-4o-mini' },
      ]);
      expect(s.generate.mock.calls.map(([target]) => target.id)).toEqual([
        'gpt-4o-mini',
        'backup',
      ]);
      expect((await s.send('new user request')).model).toBe('backup');
    },
  );

  it('reports the delayed billing block as an error when the frozen chain has no fallback', async () => {
    const s = await delayedReloadFailure([]);
    await s.run('reload');
    const result = await s.finish(billingError);
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toContain('billing blocked');
    expect(isRetryableAssistantError(result)).toBe(false);
    expect(s.state.activeHolds).toMatchObject([{ kind: 'billing' }]);
    expect(s.generate).toHaveBeenCalledOnce();
    expect((await s.send('new user request')).model).toBe('gpt-4o');
  });

  it.each(['failed', 'unchanged'])(
    'records the hold after visible output and a %s reload without replay',
    async (reload) => {
      const s = await delayedReloadFailure();
      const events = s.stream[Symbol.asyncIterator]();
      s.backend.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: 'answer',
        partial: message({
          provider: 'openai',
          model: 'gpt-4o-mini',
          stopReason: 'pending',
        }),
      });
      expect(await events.next()).toMatchObject({
        done: false,
        value: { type: 'text_delta' },
      });
      if (reload === 'failed') writeFileSync(s.projectPath, '{ malformed');
      await s.run('reload');
      const result = await s.finish(quotaError);
      expect(result.stopReason).toBe('error');
      expect(isRetryableAssistantError(result)).toBe(false);
      expect(s.state.activeHolds).toMatchObject([{ kind: 'quota' }]);
      expect(s.generate).toHaveBeenCalledOnce();
    },
  );

  it.each(['caller abort', 'owner', 'config', 'branch', 'target'])(
    'does not install a post-reload hold or retry after %s invalidates the attempt or its live route',
    async (boundary) => {
      const s = await delayedReloadFailure();
      writeFileSync(s.projectPath, '{ malformed');
      await s.run('reload');
      if (boundary === 'caller abort') s.controller.abort();
      if (boundary === 'owner') {
        s.native.owner = 'new-native-owner';
        await s.emit('session_start', 'new');
      }
      if (boundary === 'config') {
        writeFileSync(
          s.projectPath,
          JSON.stringify({
            profiles: { balanced: { medium: { thinking: 'low' } } },
          }),
        );
        await s.run('reload');
      }
      if (boundary === 'branch') s.native.branch = ['sibling'];
      const find = s.ctx.modelRegistry.find.getMockImplementation();
      if (boundary === 'target')
        s.ctx.modelRegistry.find.mockImplementation(() => undefined);
      expect((await s.finish(billingError)).stopReason).toBe(
        boundary === 'target' ? 'error' : 'aborted',
      );
      expect(s.state.activeHolds).toEqual([]);
      expect(s.generate).toHaveBeenCalledOnce();
      if (find) s.ctx.modelRegistry.find.mockImplementation(find);
      expect((await s.send('new user request')).model).toBe('gpt-4o-mini');
    },
  );

  it.each([
    ['400 invalid tool name', '400 invalid tool name'],
    ['fetch failed', 'failed after routing changed'],
    ['400 prompt is too long', 'failed after routing changed'],
  ])(
    'reports a late %s as a failure without restarting the stale route',
    async (error, visible) => {
      const s = await delayedReloadFailure([]);
      await s.run('reload');
      const result = await s.finish(error);
      expect(result.stopReason).toBe('error');
      expect(result.errorMessage).toContain(visible);
      expect(isRetryableAssistantError(result)).toBe(false);
      expect(isContextOverflow(result)).toBe(false);
      expect(s.state.activeHolds).toEqual([]);
      expect(s.generate).toHaveBeenCalledOnce();
    },
  );

  const toolReply = (id: string) =>
    message({
      provider: 'openai',
      model: 'gpt-4o-mini',
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', name: 'read', id, arguments: {} }],
    });
  const toolResult = (id: string, timestamp: number) => ({
    role: 'toolResult' as const,
    toolName: 'read',
    toolCallId: id,
    content: [{ type: 'text' as const, text: 'result' }],
    isError: false,
    timestamp,
  });

  it('discards a pending background review without retiring a native continuation after failed reload', async () => {
    const s = await reloadFixture(true);
    const release = Promise.withResolvers<void>();
    const classify = vi.fn(s.ctx.modelRegistry.classify);
    classify
      .mockImplementationOnce(async (target, context) =>
        classifierResponse(target, context, 'medium'),
      )
      .mockImplementationOnce(async (target, context) => {
        await release.promise;
        return classifierResponse(target, context, 'high');
      });
    s.ctx.modelRegistry.classify = classify;
    const steps = [toolReply('first'), toolReply('second')];
    for (const reply of steps)
      s.generate.mockReturnValueOnce(
        events({ type: 'done', reason: 'toolUse', message: reply }),
      );
    const user = s.append('task');
    const first = await s.dispatch([user]);
    const next = [user, first, toolResult('first', user.timestamp + 2)];
    const second = await s.dispatch(next);
    await vi.waitFor(() => expect(classify).toHaveBeenCalledTimes(2), {
      interval: 1,
    });
    try {
      writeFileSync(s.projectPath, '{ malformed');
      await s.run('reload');
      expect(classify.mock.calls[1]?.[2]?.signal?.aborted).toBe(true);
    } finally {
      release.resolve();
    }
    expect(
      (
        await s.dispatch([
          ...next,
          second,
          toolResult('second', user.timestamp + 4),
        ])
      ).stopReason,
    ).toBe('stop');
    expect(s.generate.mock.calls.map(([target]) => target.id)).toEqual(
      Array(3).fill('gpt-4o-mini'),
    );
    expect(s.state.lastDecision?.reuse).toBe('continuation');
  });

  it.each(['failed', 'unchanged', 'changed', 'sibling'])(
    'preserves stepped effort only on a valid continuation across the %s boundary',
    async (outcome) => {
      const s = await reloadFixture();
      const stream = createAssistantMessageEventStream();
      s.generate.mockReturnValueOnce(stream);
      await s.run('effort up');
      // Register the user's native entry after queuing, just as Pi does.
      const fresh = s.append('queued task');
      const pending = s.dispatch([fresh]);
      await vi.waitFor(() => expect(s.generate).toHaveBeenCalledOnce(), {
        interval: 1,
      });
      expect(s.generate.mock.calls[0]?.[2]?.reasoning).toBe('high');
      if (outcome === 'failed') writeFileSync(s.projectPath, '{ malformed');
      if (outcome === 'changed')
        writeFileSync(
          s.projectPath,
          JSON.stringify({
            profiles: {
              balanced: {
                medium: { model: 'openai/gpt-4o-mini', thinking: 'low' },
              },
            },
          }),
        );
      await s.run('reload');
      const assistant = toolReply('call');
      stream.push({ type: 'done', reason: 'toolUse', message: assistant });
      stream.end();
      expect((await pending).stopReason).toBe(
        outcome === 'changed' ? 'aborted' : 'toolUse',
      );
      const duration = s.state.lastDecision?.generation?.generationDurationMs;
      if (outcome === 'changed') expect(duration).toBeUndefined();
      else expect(duration).toBeGreaterThanOrEqual(0);
      if (outcome === 'sibling')
        s.ctx.sessionManager.getBranch = () => [
          { type: 'message', id: 'sibling', message: fresh },
        ];
      const follow = await s.dispatch([
        fresh,
        assistant,
        toolResult('call', fresh.timestamp + 2),
      ]);
      expect(follow.stopReason).toBe('stop');
      expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe(
        outcome === 'changed'
          ? 'low'
          : outcome === 'sibling'
            ? 'medium'
            : 'high',
      );
      expect(s.state.lastDecision?.reuse).toBe(
        outcome === 'failed' || outcome === 'unchanged'
          ? 'continuation'
          : undefined,
      );
    },
  );

  it('keeps the queue when a pin supersedes an initial advice request', async () => {
    stateMocks.advisors = {
      advisor: { enabled: true, model: 'typesafe/jev-latest' },
    };
    const s = await replayFixture();
    s.ctx.modelRegistry.classify = async (target, context) => {
      await s.run('pin micro');
      return classifierResponse(target, context, 'high');
    };
    await s.run('effort up');
    expect((await s.send()).stopReason).toBe('aborted');
    expect(s.generate).not.toHaveBeenCalled();
    expect(s.state.queuedEffort).toBe('up');
  });

  it('rejects a pin cleared after request capture and leaves the next request unpinned', async () => {
    const s = await replayFixture();
    await s.run('pin micro');
    const pending = s.send();
    await Promise.resolve(); // Registry lookup resolves; route capture precedes the clear.
    await s.run('pin auto');
    expect((await pending).stopReason).toBe('aborted');
    expect(s.generate).not.toHaveBeenCalled();
    expect((await s.send()).stopReason).toBe('stop');
    expect(s.generate.mock.calls[0]?.[0].id).toBe('gpt-4o-mini');
  });

  it('clears a pin for later requests without rewriting the in-use reply', async () => {
    const s = await replayFixture();
    await s.run('pin high');
    const stream = createAssistantMessageEventStream();
    s.generate.mockReturnValueOnce(stream);
    const pending = s.send();
    await vi.waitFor(() => expect(s.generate).toHaveBeenCalledOnce(), {
      interval: 1,
    });
    await s.run('pin auto');
    expect(s.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain(
      'from the next request',
    );
    const reply = message({ provider: 'openai', model: 'gpt-4o' });
    stream.push({ type: 'done', reason: 'stop', message: reply });
    stream.end();
    expect(await pending).toEqual(reply);
    expect(s.state.lastDecision?.targetLabel).toBe('openai/gpt-4o');
    expect((await s.send()).stopReason).toBe('stop');
    expect(s.generate.mock.calls.map(([target]) => target.id)).toEqual([
      'gpt-4o',
      'gpt-4o-mini',
    ]);
  });

  it.each(['pin high', 'pin auto', 'thinking high', 'thinking auto'])(
    'does not confirm or apply %s when Pi rejects the session append',
    async (args) => {
      const s = await replayFixture();
      if (args === 'pin auto') await s.run('pin micro');
      if (args === 'thinking auto') await s.run('thinking low');
      mockPi.setThinkingLevel.mockClear();
      mockPi.appendEntry.mockImplementationOnce(() => {
        throw new Error('PRIVATE-session-path');
      });
      await s.run(args);
      expect(s.ctx.ui.notify.mock.calls.at(-1)).toEqual([
        'Could not save router controls. No change applied.',
        'error',
      ]);
      expect(s.state.pinnedTierByProfile.balanced).toBe(
        args === 'pin auto' ? 'micro' : undefined,
      );
      expect(s.state.thinkingByProfile.balanced?.medium).toBe(
        args === 'thinking auto' ? 'low' : undefined,
      );
      expect(mockPi.setThinkingLevel).not.toHaveBeenCalled();
    },
  );

  it('drives the provider from inspector keys without persisting transient controls or reporting private IDs', async () => {
    const s = await replayFixture();
    await s.run('log on');
    const screen = async (exercise: (panel: RouterUIInspector) => void) => {
      const before = mockPi.appendEntry.mock.calls.length;
      const custom = vi.fn(
        (
          factory: (
            tui: TUI,
            theme: Theme,
            bindings: { matches: () => boolean },
            done: () => void,
          ) => RouterUIInspector,
        ) => {
          const done = vi.fn();
          const panel = factory(
            {
              terminal: { rows: 90, columns: process.stdout.columns ?? 80 },
              requestRender: vi.fn(),
            } as unknown as TUI,
            {
              ...s.ctx.ui.theme,
              bg: (_color: string, text: string) => text,
            } as unknown as Theme,
            { matches: () => false },
            done,
          );
          exercise(panel);
          panel.handleInput('\x1b');
          expect(done).toHaveBeenCalledWith('close');
          return 'close';
        },
      );
      Object.assign(s.ctx.ui, { custom });
      await s.run('details');
      expect(custom).toHaveBeenCalledOnce();
      expect(mockPi.appendEntry.mock.calls).toHaveLength(before);
    };
    const text = (panel: RouterUIInspector) => panel.render(110).join('\n');
    const activate = (panel: RouterUIInspector, tabs: number, name: string) => {
      for (let n = 0; n < tabs; n++) panel.handleInput('\t');
      expect(text(panel)).toContain(`›${name}`);
      panel.handleInput('\r');
    };
    await screen((panel) => {
      activate(panel, 3, 'Effort up');
      expect(text(panel)).toContain('one-shot effort: up');
      activate(panel, 1, 'Effort down');
      expect(s.state.queuedEffort).toBe('down');
      activate(panel, 1, 'Cancel effort');
      expect(s.state.queuedEffort).toBeUndefined();
      panel.handleInput('5');
      activate(panel, 5, 'Engine: shadow');
      expect(text(panel)).toContain('Engine: shadow (session)');
      panel.handleInput('1');
      activate(panel, 3, 'Effort up');
    });
    expect(s.generate).not.toHaveBeenCalled();
    await s.send();
    expect(s.generate.mock.calls[0]?.[2]?.reasoning).toBe('high');
    expect(s.state.lastDecision?.engine?.result.engine).toBe('shadow');
    await screen((panel) => {
      expect(text(panel)).toContain('one-shot effort: none');
      activate(panel, 2, 'Candidates');
      expect(text(panel)).toContain('Shadow after gates');
      expect(text(panel)).not.toMatch(/PRIVATE|primaryId|servedId/);
      panel.handleInput('\x1b');
      panel.handleInput('5');
      activate(panel, 8, 'Reset learning');
      expect(s.state.replaySize).toBe(1);
      panel.handleInput('\x1b');
      expect(s.state.replaySize).toBe(1);
      activate(panel, 8, 'Reset learning');
      activate(panel, 0, 'Confirm reset');
      expect(s.state.replaySize).toBe(0);
      panel.handleInput('5');
      activate(panel, 6, 'Engine: auto');
      expect(s.state.engineOverride).toBe('auto');
      activate(panel, 1, 'Inherit engine');
      expect(s.state.engineOverride).toBeUndefined();
      expect(s.state.debugHistory).toHaveLength(1);
    });
    for (const responseModel of ['gpt-4o', 'PRIVATE invalid model']) {
      s.generate.mockReturnValueOnce(
        events({
          type: 'done',
          reason: 'stop',
          message: message({
            provider: 'openai',
            model: 'gpt-4o-mini',
            responseModel,
          }),
        }),
      );
      await s.send();
      await screen((panel) => {
        const now = text(panel);
        expect(now).toContain(
          'openai/gpt-4o-mini · delegated · effort unknown',
        );
        expect(now).toContain(
          `Model mismatch · reported ${responseModel === 'gpt-4o' ? 'openai/gpt-4o' : 'ID unavailable'}`,
        );
        expect(now).toContain('no cache learning');
        expect(now).not.toContain('PRIVATE');
        panel.handleInput('4');
        expect(text(panel)).toContain('mismatches');
      });
    }
    expect(s.generate).toHaveBeenCalledTimes(3);
  });

  it('binds the same actions to the inspector and rejects all stale actions on a branch change', async () => {
    const s = await replayFixture();
    let view: RouterUIAdapters | undefined;
    const inspect = vi
      .spyOn(ui, 'openRouterInspector')
      .mockImplementation(async (_ctx, adapters) => {
        view = adapters;
        return undefined;
      });
    try {
      await s.run('settings');
    } finally {
      inspect.mockRestore();
    }
    const adapters = required<RouterUIAdapters>(view);
    const controls = required(adapters.runtimeActions);
    expect(controls.setEngine('shadow')).toBe(true);
    expect(controls.setEffort('up')).toBe(true);
    expect(adapters.getSnapshot().runtime).toMatchObject({
      engine: 'shadow',
      engineSource: 'session',
      queuedEffort: 'up',
    });
    await s.emit('session_tree');
    expect(adapters.signal?.aborted).toBe(true);
    expect(controls.setEngine('auto')).toBe(false);
    expect(controls.setEffort('down')).toBe(false);
    expect(controls.resetCache()).toBe(false);
    expect(() => controls.exportReplay(s.path)).toThrow('No router replay');
    expect(s.state.queuedEffort).toBeUndefined();
    expect(s.state.engineOverride).toBeUndefined();
    expect(existsSync(s.path)).toBe(false);
  });

  it.each(['reload', 'profile alternate', 'off', 'shutdown', 'fork'])(
    'clears queued effort on %s without treating config reload as a replacement',
    async (boundary) => {
      const s = await replayFixture();
      s.state.lastNonRouterModel = 'openai/previous';
      await s.run('engine auto');
      await s.run('effort down');
      expect(s.state.queuedEffort).toBe('down');
      if (boundary === 'shutdown') await s.emit('session_shutdown');
      else if (boundary === 'fork') {
        s.native.owner = 'fork';
        await s.emit('session_start', 'fork');
      } else await s.run(boundary);
      expect(s.state.queuedEffort).toBeUndefined();
      expect(s.state.engineOverride).toBe(
        ['shutdown', 'fork'].includes(boundary) ? undefined : 'auto',
      );
      if (boundary === 'off') expect(s.controls.setEffort('up')).toBe(false);
    },
  );

  it('applies effort once to a new native user, not to duplicate, pre-aborted or notification dispatch', async () => {
    const s = await replayFixture();
    await s.send('old');
    await s.run('effort up');
    await s.send('old', undefined, true);
    expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe('medium');
    expect((await s.send('aborted', AbortSignal.abort())).stopReason).toBe(
      'aborted',
    );
    expect(s.state.queuedEffort).toBe('up');
    const branch = s.ctx.sessionManager.getBranch;
    s.ctx.sessionManager.getBranch = () => [
      ...branch().slice(0, -1),
      {
        type: 'custom_message',
        id: 'notice',
        customType: 'subagent-notify',
        content: 'notification',
        timestamp: new Date(s.native.branch.length).toISOString(),
      },
    ];
    await s.send('notification');
    expect(s.state.queuedEffort).toBe('up');
    s.ctx.sessionManager.getBranch = branch;
    await s.send('real user');
    expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe('high');
    expect(s.state.lastDecision?.promptControl).toEqual({
      keyword: 'morethink',
      outcome: 'applied',
      source: 'queue',
    });
    expect(s.state.queuedEffort).toBeUndefined();
    await s.send('other');
    expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe('medium');
    await s.run('effort up');
    await s.run('effort down');
    await s.send('replace queue');
    expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe('low');
    await s.run('effort up');
    await s.run('effort cancel');
    await s.send('cancelled');
    expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe('medium');
  });

  it.each([
    ['subagent-notify', 'work', 'high', 'queue'],
    ['extension-context', 'work', 'high', 'queue'],
    ['subagent-notify', 'lessthink work', 'low', 'keyword-over-queue'],
    ['extension-context', 'lessthink work', 'low', 'keyword-over-queue'],
  ])(
    'consumes effort on %s appended after %s, not on the custom text or next prompt',
    async (customType, content, level, source) => {
      const s = await replayFixture();
      await s.run('effort up');
      const messages = [
        s.append(content),
        s.append('nothink injected', customType),
      ];
      expect((await s.dispatch(messages)).stopReason).toBe('stop');
      expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe(level);
      expect(s.state.lastDecision?.promptControl).toMatchObject({
        source,
        outcome: 'applied',
      });
      expect(s.state.queuedEffort).toBeUndefined();
      if (source === 'keyword-over-queue')
        expect(s.ctx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining('explicit lessthink'),
          'warning',
        );
      expect(s.generate.mock.calls.at(-1)?.[1].messages).toEqual(
        normalizeContext({ messages }).messages,
      );
      await s.dispatch([...messages, s.append('next task')]);
      expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe('medium');
      expect(s.state.lastDecision?.promptControl).toBeUndefined();
    },
  );

  it('does not reread a pre-queue keyword when a notification wakes a fresh provider', async () => {
    const s = await replayFixture();
    const old = s.append('maxthink old');
    await s.run('effort up');
    const notice = s.append('lessthink notice', 'subagent-notify');
    expect((await s.dispatch([old, notice])).stopReason).toBe('stop');
    expect(s.state.lastDecision?.promptControl).toBeUndefined();
    expect(s.state.queuedEffort).toBe('up');
    await s.dispatch([old, notice, s.append('fresh')]);
    expect(s.state.lastDecision?.promptControl).toMatchObject({
      source: 'queue',
      outcome: 'applied',
    });
    expect(s.state.queuedEffort).toBeUndefined();
  });

  it.each([
    ['up', 'lessthink work', 'low', 'high'],
    ['down', 'morethink work', 'high', 'low'],
    ['down', 'plain work', 'medium', 'low'],
  ])(
    'reserves a replacement effort %s during advice for the next prompt after %s',
    async (direction, prompt, current, next) => {
      stateMocks.advisors = {
        advisor: { enabled: true, model: 'typesafe/jev-latest' },
      };
      const s = await replayFixture();
      await s.run('effort up');
      s.ctx.modelRegistry.classify = async (target, context) => {
        if (!s.generate.mock.calls.length) await s.run(`effort ${direction}`);
        return classifierResponse(target, context, 'medium');
      };
      const messages = [s.append(prompt), s.append('nothink custom', 'extra')];
      expect((await s.dispatch(messages)).stopReason).toBe('stop');
      expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe(current);
      expect(s.state.lastDecision?.promptControl?.source).toBeUndefined();
      expect(s.state.queuedEffort).toBe(direction);
      await s.dispatch(messages);
      expect(s.state.lastDecision?.promptControl).toBeUndefined();
      expect(s.state.queuedEffort).toBe(direction);
      await s.dispatch([...messages, s.append('next')]);
      expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe(next);
      expect(s.state.lastDecision?.promptControl?.source).toBe('queue');
      expect(s.state.queuedEffort).toBeUndefined();
    },
  );

  it.each(['cancel', 'down'])(
    'retains the pre-queue boundary across effort %s during advice',
    async (action) => {
      stateMocks.advisors = {
        advisor: { enabled: true, model: 'typesafe/jev-latest' },
      };
      const s = await replayFixture();
      const old = s.append('lessthink old');
      await s.run('effort up');
      s.ctx.modelRegistry.classify = async (target, context) => {
        await s.run(`effort ${action}`);
        return classifierResponse(target, context, 'medium');
      };
      await s.dispatch([old, s.append('notice', 'subagent-notify')]);
      expect(s.state.lastDecision?.promptControl).toBeUndefined();
      expect(s.state.queuedEffort).toBe(
        action === 'cancel' ? undefined : action,
      );
    },
  );

  it('captures the queue boundary before waiting for the registry', async () => {
    const s = await replayFixture();
    await s.run('effort up');
    const running = s.send('lessthink now');
    expect(s.controls.setEffort('down')).toBe(true);
    expect((await running).stopReason).toBe('stop');
    expect(s.state.lastDecision?.promptControl).toEqual({
      keyword: 'lessthink',
      outcome: 'applied',
    });
    expect(s.state.queuedEffort).toBe('down');
  });

  it('keeps a fresh displaced keyword when its pending step is cancelled during advice', async () => {
    stateMocks.advisors = {
      advisor: { enabled: true, model: 'typesafe/jev-latest' },
    };
    const s = await replayFixture();
    s.ctx.modelRegistry.classify = async (target, context) => {
      await s.run('effort cancel');
      return classifierResponse(target, context, 'medium');
    };
    await s.run('effort up');
    const fresh = s.append('lessthink task');
    const custom = s.append('nothink custom', 'extra');
    expect((await s.dispatch([fresh, custom])).stopReason).toBe('stop');
    expect(s.state.queuedEffort).toBeUndefined();
    expect(s.state.lastDecision?.promptControl).toEqual({
      keyword: 'lessthink',
      outcome: 'applied',
    });
  });

  it('does not claim a queued effort on an unannounced sibling branch or from a foreign session', async () => {
    const s = await replayFixture();
    await s.run('effort up');
    s.native.branch = ['sibling'];
    await s.send();
    expect(s.state.queuedEffort).toBeUndefined();
    expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe('medium');
    s.native.owner = 'foreign';
    await s.run('effort up');
    expect(s.state.queuedEffort).toBeUndefined();
    expect(s.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('unavailable'),
      'error',
    );
  });

  it.each([
    ['pin medium', 'normal', 'medium', 'pin wins'],
    ['thinking low', 'normal', 'low', 'session effort override wins'],
    ['budget', 'normal', 'medium', 'soft budget wins'],
    ['keyword', 'lessthink please', 'low', 'explicit lessthink'],
    ['keyword', 'nothink please', undefined, 'explicit nothink'],
  ])(
    'consumes superseded queue for %s and %s with a reason',
    async (control, prompt, level, reason) => {
      const s = await replayFixture();
      await s.run('effort up');
      if (control === 'budget') s.state.currentConfig.maxSessionBudget = 0;
      else if (control !== 'keyword') await s.run(control);
      await s.send(prompt);
      expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe(level);
      expect(s.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining(reason),
        'warning',
      );
      expect(s.state.queuedEffort).toBeUndefined();
      expect(s.generate).toHaveBeenCalledOnce();
    },
  );

  it('steps only declared attempts, reports active holds without private group names and leaves them intact on cache reset', async () => {
    const s = await replayFixture();
    s.state.currentConfig.models = {
      primary: { model: 'openai/gpt-4o-mini', quotaGroup: 'PRIVATE-by-team' },
    };
    required(
      required(s.state.currentConfig.profiles.balanced).medium,
    ).fallbacks = ['openai/backup'];
    s.generate.mockReturnValueOnce(
      events({
        type: 'error',
        reason: 'error',
        error: message({
          stopReason: 'error',
          errorMessage:
            '429 {"code":"subscription_sharing_usage_limit_exceeded"}',
        }),
      }),
    );
    await s.run('effort up');
    await s.send();
    expect(
      s.generate.mock.calls.map(([target, , options]) => [
        target.id,
        options?.reasoning,
      ]),
    ).toEqual([
      ['gpt-4o-mini', 'high'],
      ['backup', 'high'],
    ]);
    await s.run('cache reset');
    await s.run('holds');
    expect(s.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringMatching(/Shared quota · quota · reset unknown/),
      'info',
    );
    expect(JSON.stringify(s.ctx.ui.notify.mock.calls)).not.toContain(
      'PRIVATE-by-team',
    );
    await s.send();
    expect(s.generate.mock.calls.at(-1)?.[0].id).toBe('backup');
    expect(s.generate.mock.calls.at(-1)?.[2]?.reasoning).toBe('medium');
  });

  it('exports only opt-in captures to a new private file, never overwrites, and resets locally', async () => {
    const s = await replayFixture();
    await s.run(`replay export ${s.path}`);
    expect(existsSync(s.path)).toBe(false);
    await s.run('log on');
    await s.send();
    await s.run(`replay export ${s.path}`);
    const text = readFileSync(s.path, 'utf8');
    expect(routerReplay.compare(text).steps).toHaveLength(1);
    await s.send();
    await s.run(`replay export ${s.path}`);
    expect(s.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('export failed'),
      'error',
    );
    expect(readFileSync(s.path, 'utf8')).toBe(text);
    expect(JSON.stringify(s.ctx.ui.notify.mock.calls)).not.toContain(s.path);
    await s.run('cache reset');
    expect(s.state.replaySize).toBe(0);
    expect(s.state.debugHistory).toHaveLength(2);
    expect(s.state.lastDecision?.engine).toBeUndefined();
  });

  it('records debug-opted current generations only, keeps candidates in memory and exports detached selector facts on request', async () => {
    const s = await replayFixture();
    await s.send();
    expect(s.state.replaySize).toBe(0);
    expect(s.state.lastDecision?.engine?.routes.length).toBeGreaterThan(1);
    expect(s.save).toThrow('No router replay');
    await s.run('log on');
    await s.send();
    s.generate.mockReturnValueOnce(failure());
    expect((await s.send()).stopReason).toBe('error');
    s.generate.mockReturnValueOnce(failure('aborted'));
    expect((await s.send()).stopReason).toBe('aborted');
    s.generate.mockReturnValueOnce(
      events({
        type: 'done',
        reason: 'stop',
        message: message({
          provider: 'openai',
          model: 'gpt-4o-mini',
          responseModel: 'gpt-4o',
        }),
      }),
    );
    await s.send();
    expect(s.generate).toHaveBeenCalledTimes(5);
    expect(s.state.decisionStats).toMatchObject({
      decisions: 3,
      generation: { failed: 1 },
    });
    expect(s.state.activeHolds).toEqual([]);
    expect(s.state).toMatchObject({
      replaySize: 2,
      lastDecision: {
        engine: { result: { engine: 'table' } },
        generation: { reportedModel: 'gpt-4o', modelMismatch: true },
      },
    });
    const saved = mockPi.appendEntry.mock.calls.at(-1)?.[1];
    expect(saved.lastDecision.observation.engine).toBe('table');
    expect(saved.lastDecision.generation.modelMismatch).toBe(true);
    expect(saved.debugHistory).toHaveLength(3);
    expect(JSON.stringify(mockPi.appendEntry.mock.calls)).not.toMatch(
      /reportedModel|captures|candidates|PRIVATE-prompt|PRIVATE-transport|PRIVATE-root|servedId|primaryId/,
    );
    expect(existsSync(s.path)).toBe(false);
    expect(s.save()).toBe(2);
    const text = readFileSync(s.path, 'utf8');
    expect(text).not.toMatch(/PRIVATE|openai|gpt-4o/);
    expect(routerReplay.compare(text).steps).toMatchObject([
      { matchesRecorded: true, interventions: { modelMismatch: false } },
      { matchesRecorded: true, interventions: { modelMismatch: true } },
    ]);
    await s.run('log off');
    expect(s.state.replaySize).toBe(0);
  });

  it.each([
    'clear',
    'reset',
    'engine',
    'config',
    'reload',
    'compact',
    'shutdown',
    'tree',
    'branch',
    'foreign',
  ])(
    'blocks replay after %s, including in-flight replies',
    async (boundary) => {
      const s = await replayFixture();
      await s.run('log on');
      await s.send();
      expect(s.state.replaySize).toBe(1);
      const stream = createAssistantMessageEventStream();
      s.generate.mockReturnValueOnce(stream);
      const pending = s.send();
      await vi.waitFor(() => expect(s.generate).toHaveBeenCalledTimes(2), {
        interval: 1,
      });
      if (boundary === 'clear') await s.run('log clear');
      if (boundary === 'reset') await s.run('cache reset');
      if (boundary === 'engine') await s.run('engine shadow');
      if (boundary === 'config')
        Object.assign(s.state, {
          currentConfig: structuredClone(s.state.currentConfig),
        });
      if (boundary === 'reload') await s.run('reload');
      if (
        boundary === 'compact' ||
        boundary === 'shutdown' ||
        boundary === 'tree'
      )
        await s.emit(`session_${boundary}`);
      if (boundary === 'branch') s.native.branch = ['sibling'];
      if (boundary === 'foreign') s.native.owner = 'foreign';
      stream.push({ type: 'done', reason: 'stop', message: message() });
      stream.end();
      const result = await pending;
      if (boundary === 'tree') {
        expect(result.stopReason).toBe('aborted');
        expect(s.state.accumulatedCost).toBe(0);
        expect(s.state.lastDecision).toBeUndefined();
      }
      expect(s.save).toThrow('No router replay');
      expect(existsSync(s.path)).toBe(false);
      if (boundary !== 'foreign') expect(s.state.replaySize).toBe(0);
    },
  );

  it('requires opt-in at dispatch and valid native ancestry, not just a transport ID', async () => {
    const s = await replayFixture();
    const stream = createAssistantMessageEventStream();
    s.generate.mockReturnValueOnce(stream);
    const pending = s.send();
    await vi.waitFor(() => expect(s.generate).toHaveBeenCalledOnce(), {
      interval: 1,
    });
    await s.run('log on');
    stream.push({ type: 'done', reason: 'stop', message: message() });
    stream.end();
    await pending;
    expect(s.save).toThrow('No router replay');
    s.ctx.sessionManager.getBranch = () => [
      { type: 'custom', customType: 'router-state', id: 'router-only' },
    ];
    await s.send();
    expect(s.state.replaySize).toBe(0);
    s.ctx.sessionManager.getBranch = () => [{ type: 'message', id: 'user' }];
    await s.send();
    expect(s.state.replaySize).toBe(1);
    s.ctx.sessionManager.getBranch = () => {
      throw new Error('PRIVATE-teardown');
    };
    expect(s.save).toThrow('No router replay');
    expect(s.state.replaySize).toBe(0);
    expect(existsSync(s.path)).toBe(false);
  });

  it('does not merge silent sibling branches or capture a superseded generation', async () => {
    const s = await replayFixture();
    await s.run('log on');
    await s.send();
    s.native.branch = ['sibling'];
    const stream = createAssistantMessageEventStream();
    s.generate.mockReturnValueOnce(stream);
    const earlier = s.send();
    await vi.waitFor(() => expect(s.generate).toHaveBeenCalledTimes(2), {
      interval: 1,
    });
    await s.send();
    stream.push({ type: 'done', reason: 'stop', message: message() });
    stream.end();
    await earlier;
    expect(s.save()).toBe(1);
    expect(
      routerReplay.compare(readFileSync(s.path, 'utf8')).steps[0]?.interventions
        .modelMismatch,
    ).toBe(false);
  });

  const treeFixture = async () => {
    const session = await replayFixture();
    const messages = session.ctx.sessionManager.getBranch;
    const snapshot = () => {
      const saved: unknown = mockPi.appendEntry.mock.calls.at(-1)?.[1];
      if (!isRouterPersistedState(saved)) throw new Error('Missing snapshot');
      return saved;
    };
    const visit = async (...snapshots: unknown[]) => {
      session.ctx.sessionManager.getBranch = () => [
        ...messages(),
        ...snapshots.map((data) => ({
          type: 'custom',
          customType: 'router-state',
          data,
        })),
      ];
      const writes = mockPi.appendEntry.mock.calls.length;
      const switches = mockPi.setModel.mock.calls.length;
      const thinking = mockPi.setThinkingLevel.mock.calls.length;
      await session.emit('session_tree');
      expect(mockPi.appendEntry).toHaveBeenCalledTimes(writes);
      expect(mockPi.setModel).toHaveBeenCalledTimes(switches);
      expect(mockPi.setThinkingLevel).toHaveBeenCalledTimes(thinking);
    };
    return { ...session, snapshot, visit };
  };

  it('saves layout overrides per branch, guards a stale view and rolls back failed writes', async () => {
    const status = vi.spyOn(ui, 'updateRouterUIStrip');
    try {
      const s = await treeFixture();
      const saved = s.snapshot();
      const display = () => {
        const layout = status.mock.calls.at(-1)?.[2].adapters?.layout;
        if (!layout) throw new Error('missing layout');
        return layout;
      };
      const initial = display();
      expect(initial.get()).toEqual({ placement: 'below', panel: 'inline' });
      initial.set({ placement: 'hidden', panel: 'auto' });
      const edited = s.snapshot();
      expect(edited.layout).toEqual({ placement: 'hidden', panel: 'auto' });
      await s.run('widget');
      expect(display().get().placement).toBe('below');
      await s.visit(edited, { ...edited, layout: { placement: 'bogus' } });
      expect(display().get().placement).toBe('hidden');
      initial.set('reset');
      expect(display().get().placement).toBe('hidden');
      mockPi.appendEntry.mockImplementationOnce(() => {
        throw new Error('PRIVATE');
      });
      display().set('reset');
      expect(display().get().placement).toBe('hidden');
      display().set('reset');
      expect(s.snapshot().layout).toBeUndefined();
      s.state.currentConfig.ui = { statusLine: 'compact', placement: 'above' };
      display().set({ placement: 'status' });
      await s.run('widget');
      expect(display().get().placement).toBe('above');
      expect(s.snapshot().layout).toBeUndefined();
      delete s.state.currentConfig.ui;
      await s.visit(saved);
      expect(display().get()).toEqual({ placement: 'below', panel: 'inline' });
    } finally {
      status.mockRestore();
    }
  });
  it('restores tree controls and cost in both directions before refreshing the strip or dispatching', async () => {
    const s = await treeFixture();
    s.state.currentConfig.maxSessionBudget = 0.01;
    const clean = s.snapshot();
    s.state.lastNonRouterModel = 'openai/previous';
    await s.run('thinking low');
    await s.run('mode cost');
    await s.run('widget');
    await s.run('log on');
    await s.send();
    const spent = s.snapshot();
    await s.run('pin high');
    const pinned = s.snapshot();
    expect(pinned).toMatchObject({
      pinTier: 'high',
      accumulatedCost: 0.01,
      debugEnabled: true,
    });
    const status = vi.spyOn(ui, 'updateRouterUIStrip');
    try {
      await s.visit(
        pinned,
        clean,
        { ...pinned, ownerSessionId: 'foreign' },
        { ...pinned, accumulatedCost: -1 },
      );
      expect(status.mock.calls.at(-1)?.[1]).toMatchObject({
        controls: { pin: 'auto', thinkingMedium: undefined },
        loggingEnabled: false,
        mode: { mode: 'balanced', source: 'default' },
        accumulatedCost: 0,
        actual: undefined,
      });
      expect(status.mock.calls.at(-1)?.[2].widgetEnabled).toBe(true);
      expect(s.state.lastNonRouterModel).toBeUndefined();
      await s.send('maxthink fresh');
      expect(s.state.lastDecision).toMatchObject({
        tier: 'high',
        isBudgetForced: false,
      });
      expect(s.state.replaySize).toBe(0);
      expect(s.snapshot()).toMatchObject({
        pinByProfile: {},
        thinkingByProfile: {},
        debugHistory: [],
        accumulatedCost: 0.01,
      });

      await s.visit(clean, spent);
      expect(status.mock.calls.at(-1)?.[1]).toMatchObject({
        controls: { pin: 'auto', thinkingMedium: 'low' },
        loggingEnabled: true,
        mode: { mode: 'cost', source: 'session' },
        accumulatedCost: 0.01,
        actual: { model: 'gpt-4o-mini' },
      });
      expect(status.mock.calls.at(-1)?.[2].widgetEnabled).toBe(false);
      expect(s.state.lastNonRouterModel).toBe('openai/previous');
      expect(s.state.replaySize).toBe(0);
      await s.send('maxthink over budget');
      expect(s.state.lastDecision).toMatchObject({
        tier: 'medium',
        thinking: 'low',
        isBudgetForced: true,
      });
      expect(s.state.replaySize).toBe(1);
      expect(s.snapshot().accumulatedCost).toBe(0.02);
      expect(s.snapshot().debugHistory).toHaveLength(2);

      await s.visit(pinned);
      expect(status.mock.calls.at(-1)?.[1].controls.pin).toBe('high');
      expect(s.state.replaySize).toBe(0);
      await s.send();
      expect(s.state.lastDecision).toMatchObject({
        tier: 'high',
        thinking: 'low',
        reasonCode: 'pinned',
      });
    } finally {
      status.mockRestore();
    }
  });

  it('preserves retained history and replay when clearing cannot be saved, then clears at a successful append', async () => {
    const s = await treeFixture();
    await s.run('log on');
    await s.send();
    const saved = s.snapshot();
    expect(saved.debugHistory).toHaveLength(1);
    expect(s.state.replaySize).toBe(1);
    mockPi.appendEntry.mockImplementationOnce(() => {
      throw new Error('PRIVATE-session-path');
    });
    await s.run('log clear');
    expect(s.ctx.ui.notify.mock.calls.at(-1)).toEqual([
      'Could not clear router history. No change applied.',
      'error',
    ]);
    expect(s.state.debugHistory).toHaveLength(1);
    expect(s.state.replaySize).toBe(1);
    await s.visit(saved);
    expect(s.state.debugHistory).toHaveLength(1);
    await s.send();
    expect(s.state.replaySize).toBe(1);
    await s.run('log clear');
    expect(s.ctx.ui.notify.mock.calls.at(-1)).toEqual([
      'Router log cleared',
      'info',
    ]);
    expect(s.state.replaySize).toBe(0);
    const cleared = s.snapshot();
    expect(cleared.debugHistory).toEqual([]);
    await s.visit(cleared);
    expect(s.state.debugHistory).toEqual([]);
  });

  it.each(['empty', 'foreign', 'unowned', 'malformed', 'sparse'] as const)(
    'resets all profiles and uses defaults for the %s tree destination',
    async (target) => {
      const s = await treeFixture();
      await s.run('pin high');
      await s.run('thinking low');
      await s.run('mode quality');
      await s.run('widget');
      await s.run('log on');
      await s.send();
      const outgoing = s.snapshot();
      const targets = {
        empty: [],
        foreign: [{ ...outgoing, ownerSessionId: 'foreign' }],
        unowned: [{ ...outgoing, ownerSessionId: undefined }],
        malformed: [{ ...outgoing, widgetEnabled: 'no' }],
        sparse: [
          {
            ownerSessionId: s.native.owner,
            enabled: true,
            selectedProfile: 'balanced',
            timestamp: 1,
          },
        ],
      };
      await s.visit(...targets[target]);
      expect(s.state.pinnedTierByProfile).toEqual({});
      expect(s.state.thinkingByProfile).toEqual({});
      expect(s.state.modeOverride).toBeUndefined();
      expect(s.state.widgetEnabled).toBe(true);
      expect(s.state.debugEnabled).toBe(false);
      expect(s.state.accumulatedCost).toBe(0);
      expect(s.state.lastDecision).toBeUndefined();
      await s.send();
      expect(s.state.replaySize).toBe(0);
      expect(s.state.debugHistory).toEqual([]);
      expect(s.state.lastDecision).toMatchObject({
        tier: 'medium',
        thinking: 'medium',
      });
    },
  );

  it('keeps Pi’s active model on tree changes and scopes legacy pins to the saved profile', async () => {
    const s = await treeFixture();
    const saved = {
      ...s.snapshot(),
      enabled: false,
      selectedProfile: 'alternate',
      pinTier: 'high',
      thinkingByProfile: { alternate: { high: 'low' } },
    };
    await s.visit(saved);
    expect(s.state.routerEnabled).toBe(true);
    expect(s.state.selectedProfile).toBe('balanced');
    expect(s.state.pinnedTierByProfile).toEqual({ alternate: 'high' });
    await s.send();
    expect(s.state.lastDecision?.tier).toBe('medium');
    s.ctx.model = { provider: 'router', id: 'alternate' };
    await s.visit(saved);
    expect(s.state.selectedProfile).toBe('alternate');
    expect(s.state.thinkingByProfile).toEqual(saved.thinkingByProfile);
    expect(s.state.thinkingByProfile.alternate).not.toBe(
      saved.thinkingByProfile.alternate,
    );
    s.ctx.model = { provider: 'router', id: 'removed' };
    await s.visit({
      ...saved,
      enabled: true,
      selectedProfile: 'removed',
      thinkingByProfile: {},
    });
    expect(s.state.routerEnabled).toBe(false);
    expect(s.state.selectedProfile).toBeUndefined();
    expect(s.state.pinnedTierByProfile).toEqual({});
    expect(s.state.thinkingByProfile).toEqual({});
    s.ctx.model = { provider: 'openai', id: 'current' };
    await s.visit({ ...saved, enabled: true });
    expect(s.state.routerEnabled).toBe(false);
    expect(s.state.lastNonRouterModel).toBe('openai/current');
    mockPi.setModel.mockClear();
    await s.emit('turn_end');
    expect(mockPi.setModel).not.toHaveBeenCalled();
    expect(s.snapshot().enabled).toBe(false);
  });

  it('uses configured logging only when the tree destination has no saved preference', async () => {
    const s = await treeFixture();
    const disabled = s.snapshot();
    s.state.currentConfig.debug = true;
    await s.visit();
    await s.send();
    expect(s.state.replaySize).toBe(1);
    await s.visit(disabled);
    await s.send();
    expect(s.state.replaySize).toBe(0);
    expect(s.state.debugHistory).toEqual([]);
    delete s.state.currentConfig.debug;
    await s.run('log on');
    await s.visit();
    expect(s.state.debugEnabled).toBe(false);
  });

  it('does not finish a stale session restore over a newer tree selection', async () => {
    const s = await treeFixture();
    await s.visit({
      ...s.snapshot(),
      selectedProfile: 'alternate',
      pinTier: 'high',
    });
    const resuming = s.emit('session_start', 'resume');
    await s.visit();
    await resuming;
    expect(s.state.selectedProfile).toBe('balanced');
    expect(s.state.pinnedTierByProfile).toEqual({});
    expect(mockPi.appendEntry).toHaveBeenCalledOnce();
    expect(mockPi.setModel).toHaveBeenCalledOnce();
  });

  it('does not persist an outgoing profile switch after tree navigation or suppress the next effort selection', async () => {
    const s = await treeFixture();
    const switchResult = Promise.withResolvers<boolean>();
    mockPi.setModel.mockReturnValueOnce(switchResult.promise);
    const switching = s.run('profile alternate');
    expect(mockPi.setModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'alternate' }),
    );
    mockPi.appendEntry.mockClear();
    await s.visit();
    switchResult.resolve(true);
    await switching;
    expect(mockPi.appendEntry).not.toHaveBeenCalled();
    expect(s.state.selectedProfile).toBe('balanced');
    for (const handler of handlersFor('thinking_level_select'))
      await handler({ level: 'low', previousLevel: 'medium' }, s.ctx);
    expect(s.snapshot().thinkingByProfile?.balanced?.high).toBe('low');
  });

  it('refreshes the strip on tree navigation without waiting for another generation', async () => {
    const s = await replayFixture();
    await s.send();
    const data = mockPi.appendEntry.mock.calls.at(-1)?.[1];
    await s.run('effort up');
    const status = vi.spyOn(ui, 'updateRouterUIStrip');
    try {
      s.ctx.sessionManager.getBranch = () => [
        { type: 'custom', customType: 'router-state', data },
      ];
      await s.emit('session_tree');
      const restored = status.mock.calls.at(-1)?.[1];
      expect(restored?.actual).toMatchObject({ model: 'gpt-4o-mini' });
      expect(restored?.runtime?.queuedEffort).toBeUndefined();
      s.ctx.sessionManager.getBranch = () => [];
      await s.emit('session_tree');
      expect(status.mock.calls.at(-1)?.[1].actual).toBeUndefined();
      expect(s.generate).toHaveBeenCalledTimes(1);
    } finally {
      status.mockRestore();
    }
  });

  it('restores only compact branch-local history on native tree changes and never restores replay on resume or fork', async () => {
    const s = await replayFixture();
    await s.run('log on');
    await s.send();
    const data = mockPi.appendEntry.mock.calls.at(-1)?.[1];
    await s.send();
    expect(s.state.replaySize).toBe(2);
    s.ctx.sessionManager.getBranch = () => [
      { type: 'message', id: 'ancestor' },
      { type: 'custom', customType: 'router-state', data },
      {
        type: 'custom',
        customType: 'router-state',
        data: { ...data, ownerSessionId: 'foreign', debugHistory: [] },
      },
    ];
    await s.emit('session_tree');
    expect(s.state.debugHistory).toHaveLength(1);
    expect(s.state.lastDecision?.engine).toBeUndefined();
    expect(s.state.replaySize).toBe(0);
    await s.send();
    expect(s.state.replaySize).toBe(1);
    await s.emit('session_start', 'resume');
    expect(s.state.replaySize).toBe(0);
    expect(s.state.debugHistory).toHaveLength(1);
    s.native.owner = 'new-child';
    await s.emit('session_start', 'fork');
    expect(s.state.lastDecision).toBeUndefined();
    expect(s.state.debugEnabled).toBe(false);
    expect(s.state.debugHistory).toEqual([]);
  });

  it('collects only when debug is on and retains 50 decisions', async () => {
    routerExtension(mockPi);
    const ctx = buildMockCtx();
    Object.assign(ctx.modelRegistry, { streamSimple: vi.fn(() => done()) });
    for (const handler of handlersFor('session_start'))
      await handler({ reason: 'new' }, ctx);
    const provider = mockPi.registerProvider.mock.calls.at(-1)?.[1];
    const command = mockPi.registerCommand.mock.calls.find(
      ([name]) => name === 'router',
    )?.[1] as Parameters<ExtensionAPI['registerCommand']>[1];
    const send = async (timestamp: number) => {
      const stream = provider?.streamSimple?.(
        model('balanced', { provider: 'router' }),
        normalizeContext({
          messages: [{ role: 'user', content: `task ${timestamp}`, timestamp }],
        }),
      );
      if (!stream) throw new Error('Missing router stream');
      for await (const event of stream) expect(event).toBeDefined();
      expect((await stream.result()).stopReason).toBe('stop');
    };
    await send(1);
    expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
      debugHistory: [],
      lastDecision: expect.any(Object),
    });
    await command.handler('log on', ctx as unknown as ExtensionCommandContext);
    for (let turn = 2; turn <= 53; turn++) await send(turn);
    const before = mockPi.appendEntry.mock.calls.at(-1)?.[1];
    expect(before.debugHistory).toHaveLength(50);
    await command.handler('log off', ctx as unknown as ExtensionCommandContext);
    await send(54);
    expect(mockPi.appendEntry.mock.calls.at(-1)?.[1].debugHistory).toEqual(
      before.debugHistory,
    );
    const status = vi.spyOn(ui, 'updateRouterUIStrip');
    try {
      await command.handler(
        'log clear',
        ctx as unknown as ExtensionCommandContext,
      );
      expect(status).toHaveBeenCalledOnce();
      expect(status.mock.calls.at(-1)?.[1].history).toEqual([]);
    } finally {
      status.mockRestore();
    }
    expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
      debugEnabled: false,
      debugHistory: [],
      lastDecision: expect.any(Object),
    });
    ctx.mode = 'rpc';
    await command.handler('usage', ctx as unknown as ExtensionCommandContext);
    expect(ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain(
      'Retained active-branch history: 0 decisions',
    );
    expect(ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain(
      'History collection is off · /router log on',
    );
    expect(ctx.ui.notify.mock.calls.at(-1)?.[0]).not.toContain(
      'Known generation cost: $0.5000',
    );
  });

  it('persists and publishes the final off state when reload removes the active profile', async () => {
    const status = vi.spyOn(ui, 'updateRouterUIStrip');
    try {
      routerExtension(mockPi);
      const ctx = buildMockCtx();
      for (const handler of handlersFor('session_start'))
        await handler({ reason: 'new' }, ctx);
      const command = mockPi.registerCommand.mock.calls.find(
        ([name]) => name === 'router',
      )?.[1];
      if (!command) throw new Error('Missing router command');
      stateMocks.removeBalancedProfile = true;
      status.mockClear();
      mockPi.appendEntry.mockClear();
      await command.handler(
        'reload',
        ctx as unknown as ExtensionCommandContext,
      );
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({ enabled: false, selectedProfile: '' }),
      );
      expect(status).toHaveBeenCalledTimes(1);
      expect(status.mock.calls.at(-1)?.[1]).toMatchObject({
        profile: 'none',
        lifecycle: 'off',
      });
      expect(mockPi.appendEntry.mock.invocationCallOrder.at(-1)).toBeLessThan(
        status.mock.invocationCallOrder.at(-1) ?? 0,
      );
    } finally {
      status.mockRestore();
    }
  });

  it('persists and restores the newest identical zero-cost decisions after history fills', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      routerExtension(mockPi);
      const ctx = buildMockCtx();
      Object.assign(ctx.modelRegistry, {
        streamSimple: () =>
          events({
            type: 'done',
            reason: 'stop',
            message: message({
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
            }),
          }),
      });
      for (const handler of handlersFor('session_start'))
        await handler({ reason: 'new' }, ctx);
      const command = mockPi.registerCommand.mock.calls.find(
        ([name]) => name === 'router',
      )?.[1];
      await command?.handler(
        'log on',
        ctx as unknown as ExtensionCommandContext,
      );
      const provider = mockPi.registerProvider.mock.calls.at(-1)?.[1];
      for (let turn = 1; turn <= 55; turn++) {
        now.mockReturnValue(turn * 1000);
        const stream = provider?.streamSimple?.(
          model('balanced', { provider: 'router' }),
          normalizeContext({
            messages: [{ role: 'user', content: 'task', timestamp: turn }],
          }),
        );
        if (!stream) throw new Error('Missing router stream');
        for await (const event of stream) expect(event).toBeDefined();
        expect((await stream.result()).stopReason).toBe('stop');
      }
      const snapshot = mockPi.appendEntry.mock.calls.at(-1)?.[1];
      expect(snapshot.debugHistory).toHaveLength(50);
      expect(snapshot.debugHistory[0].timestamp).toBe(6000);
      expect(snapshot.debugHistory.at(-1).timestamp).toBe(55000);
      ctx.sessionManager.getBranch = () => [
        { type: 'custom', customType: 'router-state', data: snapshot },
      ];
      for (const handler of handlersFor('session_start'))
        await handler({ reason: 'resume' }, ctx);
      expect(mockPi.appendEntry.mock.calls.at(-1)?.[1].debugHistory).toEqual(
        snapshot.debugHistory,
      );
    } finally {
      now.mockRestore();
    }
  });

  it('restores micro pins and thinking overrides without migration', async () => {
    routerExtension(mockPi);
    const ctx = buildMockCtx();
    ctx.sessionManager.getBranch = () => [
      {
        type: 'custom',
        customType: 'router-state',
        data: {
          enabled: true,
          selectedProfile: 'balanced',
          pinTier: 'micro',
          thinkingByProfile: { balanced: { micro: 'off' } },
          timestamp: 1,
        },
      },
    ];
    for (const handler of handlersFor('session_start')) {
      await handler({}, ctx);
    }
    expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
      pinTier: 'micro',
      thinkingByProfile: { balanced: { micro: 'off' } },
    });
  });

  it.each([
    undefined,
    'custom-rule',
    'micro-mechanical',
    'heuristic',
    'safety-floor',
    'budget-floor-conflict',
  ])(
    'sanitizes historical source %s at append, notification and status boundaries',
    async (reasonCode) => {
      routerExtension(mockPi);
      const ctx = buildMockCtx();
      const leaked =
        'private-key https://remote.invalid task transcript classifier explanation';
      const oldDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'openai',
        targetModelId: 'gpt-4o',
        targetLabel: 'openai/gpt-4o',
        thinking: 'high',
        timestamp: 1,
        reasonCode,
        reasoning: leaked,
        apiKey: leaked,
        endpoint: leaked,
        rawResponse: leaked,
      };
      const saved = {
        enabled: true,
        selectedProfile: 'balanced',
        timestamp: 1,
        pinByProfile: { balanced: 'high' },
        thinkingByProfile: { balanced: { high: 'high' } },
        accumulatedCost: 1.25,
        debugEnabled: true,
        lastDecision: oldDecision,
        debugHistory: [oldDecision],
        widgetEnabled: true,
      };
      ctx.sessionManager.getBranch = () => [
        { type: 'custom', customType: 'router-state', data: saved },
      ];
      for (const handler of handlersFor('session_start'))
        await handler({ reason: 'switch' }, ctx);
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          pinByProfile: { balanced: 'high' },
          thinkingByProfile: { balanced: { high: 'high' } },
          accumulatedCost: 1.25,
          debugEnabled: true,
          widgetEnabled: true,
          lastDecision: expect.objectContaining({ reasonCode: 'legacy' }),
          debugHistory: [expect.objectContaining({ reasonCode: 'legacy' })],
        }),
      );
      for (const handler of handlersFor('thinking_level_select'))
        await handler({ level: 'low' }, ctx);
      await notifyDiagnostics(ctx);
      const output = JSON.stringify([
        ctx.ui.notify.mock.calls,
        mockPi.appendEntry.mock.calls,
        ctx.ui.setStatus.mock.calls,
        ctx.ui.setWidget.mock.calls,
      ]);
      for (const text of [
        'private-key',
        'remote.invalid',
        'task transcript',
        'classifier explanation',
        'reasoning',
        'rawResponse',
      ])
        expect(output).not.toContain(text);
      expect(saved.lastDecision.reasoning).toBe(leaked);
    },
  );

  it('does not restore an unknown reason code into the append or UI paths', async () => {
    routerExtension(mockPi);
    const ctx = buildMockCtx();
    ctx.sessionManager.getBranch = () => [
      {
        type: 'custom',
        customType: 'router-state',
        data: {
          enabled: true,
          selectedProfile: 'balanced',
          timestamp: 1,
          lastDecision: {
            profile: 'balanced',
            tier: 'high',
            phase: 'planning',
            targetProvider: 'openai',
            targetModelId: 'gpt-4o',
            targetLabel: 'openai/gpt-4o',
            thinking: 'high',
            timestamp: 1,
            reasonCode: 'private-key',
            reasoning: 'legacy-looking text',
          },
        },
      },
    ];
    for (const handler of handlersFor('session_start'))
      await handler({ reason: 'switch' }, ctx);
    expect(JSON.stringify(mockPi.appendEntry.mock.calls)).not.toContain(
      'private-key',
    );
    expect(
      mockPi.appendEntry.mock.calls.at(-1)?.[1].lastDecision,
    ).toBeUndefined();
  });

  it('keeps restored branch snapshots immutable when thinking changes', async () => {
    routerExtension(mockPi);
    const ctx = buildMockCtx();
    const saved = {
      enabled: true,
      selectedProfile: 'balanced',
      timestamp: 1,
      thinkingByProfile: { balanced: Object.freeze({ high: 'high' }) },
    };
    ctx.sessionManager.getBranch = () => [
      { type: 'custom', customType: 'router-state', data: saved },
    ];
    for (const handler of handlersFor('session_start'))
      await handler({ reason: 'switch' }, ctx);
    const before = structuredClone(mockPi.appendEntry.mock.calls.at(-1)?.[1]);
    for (const handler of handlersFor('thinking_level_select'))
      await handler({ level: 'low' }, ctx);
    expect(saved.thinkingByProfile.balanced.high).toBe('high');
    expect(mockPi.appendEntry.mock.calls[0]?.[1]).toEqual(before);
    expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
      thinkingByProfile: { balanced: { high: 'low' } },
    });
  });

  it('persists identical initial state separately on a new branch', async () => {
    routerExtension(mockPi);
    for (const handler of handlersFor('session_start')) {
      await handler({ reason: 'new' }, buildMockCtx());
      await handler({ reason: 'new' }, buildMockCtx());
    }
    expect(mockPi.appendEntry).toHaveBeenCalledTimes(2);
  });

  describe('session mode override', () => {
    const owned = (id: string) => {
      const ctx = buildMockCtx();
      Object.assign(ctx.sessionManager, { getSessionId: () => id });
      return ctx;
    };
    const router = () => {
      const command = mockPi.registerCommand.mock.calls.find(
        ([name]) => name === 'router',
      )?.[1] as Parameters<ExtensionAPI['registerCommand']>[1] | undefined;
      if (!command) throw new Error('Missing router command');
      return (args: string, ctx: ReturnType<typeof buildMockCtx>) =>
        command.handler(args, ctx as unknown as ExtensionCommandContext);
    };
    const start = async (
      reason: string,
      ctx: ReturnType<typeof buildMockCtx>,
    ) => {
      for (const handler of handlersFor('session_start'))
        await handler({ reason }, ctx);
    };
    const relaunch = () => {
      eventListeners = {};
      mockPi = buildMockPi();
      routerExtension(mockPi);
    };
    const savedOverride = async () => {
      routerExtension(mockPi);
      const ctx = owned('owner');
      await start('new', ctx);
      await router()('mode cost', ctx);
      const saved = mockPi.appendEntry.mock.calls.at(-1)?.[1];
      expect(saved).toMatchObject({
        modeOverride: 'cost',
        ownerSessionId: 'owner',
      });
      return saved;
    };

    it('restores the override when the same session resumes', async () => {
      const saved = await savedOverride();
      relaunch();
      const ctx = owned('owner');
      ctx.sessionManager.getBranch = () => [
        { type: 'custom', customType: 'router-state', data: saved },
      ];
      await start('resume', ctx);
      await router()('mode', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        'Mode: cost (session)',
        'info',
      );
    });

    it.each(['fork', 'new'])(
      'does not carry the override into a %s session',
      async (reason) => {
        const saved = await savedOverride();
        relaunch();
        const ctx = owned('child');
        ctx.sessionManager.getBranch = () => [
          { type: 'custom', customType: 'router-state', data: saved },
        ];
        await start(reason, ctx);
        await router()('mode', ctx);
        expect(ctx.ui.notify).toHaveBeenLastCalledWith(
          'Mode: balanced (default)',
          'info',
        );
        expect(
          mockPi.appendEntry.mock.calls.at(-1)?.[1].modeOverride,
        ).toBeUndefined();
      },
    );
  });

  it('invalidates the old provider runtime on owned native tree navigation only', async () => {
    routerExtension(mockPi);
    const ctx = buildMockCtx();
    Object.assign(ctx.sessionManager, { getSessionId: () => 'owner' });
    const generate = vi.fn(() => done());
    Object.assign(ctx.modelRegistry, { streamSimple: generate });
    for (const handler of handlersFor('session_start'))
      await handler({ reason: 'new' }, ctx);
    const oldProvider = mockPi.registerProvider.mock.calls.at(-1)?.[1];
    const registrations = mockPi.registerProvider.mock.calls.length;
    const foreign = buildMockCtx();
    Object.assign(foreign.sessionManager, { getSessionId: () => 'foreign' });
    for (const handler of handlersFor('session_tree'))
      await handler({ newLeafId: 'other', oldLeafId: 'old' }, foreign);
    expect(mockPi.registerProvider).toHaveBeenCalledTimes(registrations);
    for (const handler of handlersFor('session_tree'))
      await handler({ newLeafId: 'new', oldLeafId: 'old' }, ctx);
    expect(mockPi.registerProvider).toHaveBeenCalledTimes(registrations + 1);
    const stream = oldProvider?.streamSimple?.(
      model('balanced', { provider: 'router' }),
      normalizeContext({
        messages: [{ role: 'user', content: 'old task', timestamp: 1 }],
      }),
    );
    if (!stream) throw new Error('Missing router stream');
    for await (const event of stream) expect(event).toBeDefined();
    expect((await stream.result()).stopReason).toBe('aborted');
    expect(generate).not.toHaveBeenCalled();
  });

  it('initialize and register commands, provider, and event hooks', () => {
    routerExtension(mockPi);

    expect(mockPi.registerProvider).toHaveBeenCalledWith(
      'router',
      expect.any(Object),
    );
    expect(mockPi.registerCommand).toHaveBeenCalledWith(
      'router',
      expect.any(Object),
    );
    expect(mockPi.on).toHaveBeenCalledWith(
      'session_start',
      expect.any(Function),
    );
    expect(mockPi.on).toHaveBeenCalledWith(
      'model_select',
      expect.any(Function),
    );
    expect(mockPi.on).toHaveBeenCalledWith('turn_end', expect.any(Function));
  });

  it('restore state from session on session_start hook', async () => {
    routerExtension(mockPi);

    const mockCtx = buildMockCtx();
    mockCtx.sessionManager.getBranch = () => [
      {
        type: 'custom',
        customType: 'router-state',
        data: {
          enabled: true,
          selectedProfile: 'balanced',
          pinByProfile: { balanced: 'high' },
          thinkingByProfile: {},
          debugEnabled: true,
          widgetEnabled: true,
          accumulatedCost: 0.012,
          timestamp: Date.now(),
        },
      },
      {
        type: 'custom',
        customType: 'other-extension-state',
        data: {
          enabled: false,
          selectedProfile: 'other',
          timestamp: Date.now(),
        },
      },
    ];

    const sessionStartHandlers = eventListeners.session_start || [];
    for (const handler of sessionStartHandlers) {
      await handler({}, mockCtx);
    }

    expect(mockCtx.ui.setStatus).toHaveBeenCalled();
    expect(mockPi.setModel).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'router', id: 'balanced' }),
    );
  });

  it('handle model select hook', async () => {
    routerExtension(mockPi);

    const mockCtx = buildMockCtx();

    const sessionStartHandlers = eventListeners.session_start || [];
    for (const handler of sessionStartHandlers) {
      await handler({}, mockCtx);
    }

    const modelSelectHandlers = eventListeners.model_select || [];
    for (const handler of modelSelectHandlers) {
      await handler({ model: { provider: 'router', id: 'balanced' } }, mockCtx);
    }

    expect(mockCtx.ui.setStatus).toHaveBeenCalled();
    expect(stateMocks.saveLastRouterProfile).toHaveBeenCalledWith('balanced');
  });

  it('enforce router model on turn_end hook', async () => {
    routerExtension(mockPi);

    const mockCtx = buildMockCtx();

    const sessionStartHandlers = eventListeners.session_start || [];
    for (const handler of sessionStartHandlers) {
      await handler({}, mockCtx);
    }

    const modelSelectHandlers = eventListeners.model_select || [];
    for (const handler of modelSelectHandlers) {
      await handler({ model: { provider: 'router', id: 'balanced' } }, mockCtx);
    }

    mockCtx.model = { provider: 'openai', id: 'gpt-4o' };

    const turnEndHandlers = eventListeners.turn_end || [];
    for (const handler of turnEndHandlers) {
      await handler({}, mockCtx);
    }

    expect(mockPi.setModel).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'router', id: 'balanced' }),
    );
  });

  describe('model_select event', () => {
    it.each([
      [272_000, 'set', false],
      [272_001, 'set', true],
      [272_001, 'cycle', true],
      [272_001, 'restore', false],
      [null, 'set', false],
    ] as const)(
      'only shows a measured tiered catalog estimate for a material increase (%s, %s)',
      async (tokens, source, warned) => {
        routerExtension(mockPi);
        const ctx = {
          ...buildMockCtx(),
          getContextUsage: () => ({
            tokens,
            contextWindow: 1_000_000,
            percent: null,
          }),
        };
        for (const handler of handlersFor('session_start'))
          await handler({}, ctx);
        ctx.ui.notify.mockClear();
        const base = { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 };
        const previous = model('standard', {
          contextWindow: 1_000_000,
          cost: base,
        });
        const next = model('large', {
          contextWindow: 1_000_000,
          cost: {
            ...base,
            tiers: [
              {
                ...base,
                input: 2,
                cacheRead: 0.2,
                inputTokensAbove: 272_000,
              },
            ],
          },
        });
        for (const handler of handlersFor('model_select'))
          await handler({ model: next, previousModel: previous, source }, ctx);
        const warnings = ctx.ui.notify.mock.calls.filter(([text]) =>
          String(text).startsWith('Cost ↑'),
        );
        expect(warnings).toEqual(
          warned
            ? [
                [
                  'Cost ↑ · 272K input · cold $0.54 · next $0.05–$0.54 · catalog',
                  'warning',
                ],
              ]
            : [],
        );
        expect(ctx.ui.setHiddenThinkingLabel).toHaveBeenCalled();
      },
    );

    it('set routerEnabled=false, record lastNonRouterModel, and call setHiddenThinkingLabel for non-router model', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      mockPi.appendEntry.mockClear();

      const modelSelectHandlers = eventListeners.model_select || [];
      for (const handler of modelSelectHandlers) {
        await handler(
          { model: { provider: 'anthropic', id: 'claude-3-5-sonnet' } },
          mockCtx,
        );
      }

      expect(mockCtx.ui.setHiddenThinkingLabel).toHaveBeenCalled();

      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: false,
          lastNonRouterModel: 'anthropic/claude-3-5-sonnet',
        }),
      );
    });

    it('be a no-op before session_start (isInitialized=false)', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();

      mockPi.appendEntry.mockClear();
      mockCtx.ui.setStatus.mockClear();

      const modelSelectHandlers = eventListeners.model_select || [];
      for (const handler of modelSelectHandlers) {
        await handler(
          { model: { provider: 'anthropic', id: 'claude-3-5-sonnet' } },
          mockCtx,
        );
      }

      expect(mockPi.appendEntry).not.toHaveBeenCalled();
      expect(mockCtx.ui.setHiddenThinkingLabel).not.toHaveBeenCalled();
    });
  });

  describe('thinking_level_select event', () => {
    it.each([
      ['a regular model', { provider: 'openai', id: 'gpt-4o' }],
      ['another router profile', { provider: 'router', id: 'alternate' }],
    ] as const)(
      'ignores the thinking change Pi emits while switching to %s',
      async (_label, next) => {
        routerExtension(mockPi);
        const ctx = buildMockCtx();
        for (const handler of handlersFor('session_start'))
          await handler({}, ctx);
        // Pi applies the new model, emits its thinking change, then model_select.
        Object.assign(ctx, { model: next });
        for (const handler of handlersFor('thinking_level_select'))
          handler({ level: 'high', previousLevel: 'medium' }, ctx);
        for (const handler of handlersFor('model_select'))
          await handler(
            {
              model: model(next.id, { provider: next.provider }),
              previousModel: model('balanced', { provider: 'router' }),
              source: 'set',
            },
            ctx,
          );
        expect(
          mockPi.appendEntry.mock.calls.at(-1)?.[1].thinkingByProfile,
        ).toEqual({});
      },
    );

    it.each([false, true])(
      'keeps per-tier effort after internal display sync (deferred=%s)',
      async (deferred) => {
        stateMocks.advisors = {
          advisor: {
            enabled: true,
            model: 'typesafe/jev-latest',
            maxRetries: 1,
            timeoutMs: 750,
            confidenceThreshold: 0.65,
            probabilityThreshold: 0.8,
            maxStateTokens: 3000,
          },
        };
        const ctx = buildMockCtx();
        let display: ThinkingLevel = 'high';
        const pending: Array<{
          level: ThinkingLevel;
          previousLevel: ThinkingLevel;
        }> = [];
        mockPi.getThinkingLevel.mockImplementation(() => display);
        mockPi.setThinkingLevel.mockImplementation((level: ThinkingLevel) => {
          if (display === level) return;
          const event = { level, previousLevel: display };
          display = level;
          if (deferred) pending.push(event);
          else
            for (const handler of handlersFor('thinking_level_select'))
              handler(event, ctx);
        });
        let choice = 'high';
        const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as {
            questions: { route: { criteria: Record<string, string> } };
          };
          const ids = Object.keys(body.questions.route.criteria);
          const selected = ids.find((id) => id.startsWith(`${choice}|`));
          return new Response(
            JSON.stringify({
              answers: {
                route: {
                  type: 'choice',
                  choice: selected,
                  confidence: 1,
                  probabilities: Object.fromEntries(
                    ids.map((id) => [id, id === selected ? 1 : 0]),
                  ),
                },
              },
            }),
          );
        });
        vi.stubGlobal('fetch', fetch);
        try {
          routerExtension(mockPi);
          Object.assign(ctx.modelRegistry, {
            streamSimple: vi.fn(() => done()),
          });
          for (const handler of handlersFor('session_start'))
            await handler({ reason: 'new' }, ctx);
          for (const tier of ['high', 'micro', 'micro']) {
            choice = tier;
            for (const handler of handlersFor('turn_start'))
              await handler({}, ctx);
            const provider = mockPi.registerProvider.mock.calls.at(-1)?.[1];
            const stream = provider?.streamSimple?.(
              model('balanced', { provider: 'router' }),
              normalizeContext({
                messages: [
                  {
                    role: 'user',
                    content: 'Synthetic task',
                    timestamp: fetch.mock.calls.length + 1,
                  },
                ],
              }),
            );
            if (!stream) throw new Error('Missing router stream');
            for await (const event of stream) expect(event).toBeDefined();
            expect(await stream.result()).toMatchObject({ stopReason: 'stop' });
            const persistedDecisions = mockPi.appendEntry.mock.calls.map(
              ([, state]) => state.lastDecision?.tier,
            );
            expect(persistedDecisions.at(-1)).toBe(tier);
            for (const event of pending.splice(0))
              for (const handler of handlersFor('thinking_level_select'))
                await handler(event, ctx);
            expect(
              mockPi.appendEntry.mock.calls.at(-1)?.[1].thinkingByProfile,
            ).toEqual({});
            expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
              lastDecision: {
                tier,
                thinking: tier === 'micro' ? 'off' : 'medium',
              },
            });
          }
          for (const handler of handlersFor('thinking_level_select'))
            await handler({ level: 'low', previousLevel: display }, ctx);
          expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
            thinkingByProfile: {
              balanced: {
                high: 'low',
                medium: 'low',
                low: 'low',
                micro: 'low',
              },
            },
          });
        } finally {
          vi.unstubAllGlobals();
        }
      },
    );
    it.each(['max', 'minimal'])(
      'rejects an %s override when the router exists but all backing models are unavailable',
      async (level) => {
        routerExtension(mockPi);
        const ctx = buildMockCtx();
        ctx.modelRegistry.find.mockImplementation((provider, id) =>
          provider === 'router' ? model(id, { provider }) : undefined,
        );
        for (const handler of handlersFor('session_start'))
          await handler({}, ctx);
        mockPi.appendEntry.mockClear();
        for (const handler of handlersFor('thinking_level_select'))
          handler({ level, previousLevel: 'medium' }, ctx);
        expect(mockPi.appendEntry).not.toHaveBeenCalled();
        expect(mockPi.setThinkingLevel).toHaveBeenLastCalledWith('medium');
        expect(ctx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining('leaves no eligible route'),
          'warning',
        );
      },
    );

    it.each(['max', 'minimal'] as const)(
      'accepts an unsupported %s override by running the clamped equivalent level',
      async (level) => {
        routerExtension(mockPi);
        const ctx = buildMockCtx();
        ctx.modelRegistry.find.mockImplementation((provider, id) =>
          model(id, {
            provider,
            thinkingLevelMap: { max: null, minimal: null },
          }),
        );
        for (const handler of handlersFor('session_start'))
          await handler({}, ctx);
        mockPi.appendEntry.mockClear();
        for (const handler of handlersFor('thinking_level_select'))
          handler({ level, previousLevel: 'medium' }, ctx);
        expect(mockPi.appendEntry).toHaveBeenCalledWith(
          'router-state',
          expect.objectContaining({
            thinkingByProfile: {
              balanced: {
                high: level,
                medium: level,
                low: level,
                micro: level,
              },
            },
          }),
        );
        const runs = level === 'max' ? 'high' : 'low';
        expect(ctx.ui.notify).toHaveBeenCalledWith(
          `Router thinking set to ${level}; high runs at ${runs}, medium runs at ${runs}, micro runs at ${runs}`,
          'info',
        );
      },
    );

    it.each(['thinking', 'image'] as const)(
      'preserves configured %s coverage when the override clamps to a supported level',
      async (capability) => {
        routerExtension(mockPi);
        const ctx = buildMockCtx();
        ctx.modelRegistry.find.mockImplementation((provider, id) =>
          model(id, {
            provider,
            input:
              capability === 'image' && id === 'gpt-4o'
                ? ['text']
                : ['text', 'image'],
            thinkingLevelMap: { low: null },
          }),
        );
        for (const handler of handlersFor('session_start'))
          await handler({}, ctx);
        mockPi.appendEntry.mockClear();
        for (const handler of handlersFor('thinking_level_select'))
          handler({ level: 'low', previousLevel: 'medium' }, ctx);
        expect(mockPi.appendEntry).toHaveBeenCalledWith(
          'router-state',
          expect.objectContaining({
            thinkingByProfile: {
              balanced: {
                high: 'low',
                medium: 'low',
                low: 'low',
                micro: 'low',
              },
            },
          }),
        );
        expect(ctx.ui.notify).not.toHaveBeenCalledWith(
          expect.stringContaining('unchanged'),
          'warning',
        );
      },
    );

    it('apply thinking level as all-tier override for active profile', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      mockPi.appendEntry.mockClear();

      const thinkingHandlers = eventListeners.thinking_level_select || [];
      for (const handler of thinkingHandlers) {
        handler({ level: 'high' }, mockCtx);
      }

      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          thinkingByProfile: {
            balanced: {
              high: 'high',
              medium: 'high',
              low: 'high',
              micro: 'high',
            },
          },
        }),
      );
    });

    it('ignore Pi startup thinking selection but keep user changes', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({ reason: 'startup' }, mockCtx);
      }

      mockPi.appendEntry.mockClear();
      const thinkingHandlers = eventListeners.thinking_level_select || [];
      for (const handler of thinkingHandlers) {
        handler({ level: 'medium', previousLevel: 'off' }, mockCtx);
      }
      expect(mockPi.appendEntry).not.toHaveBeenCalled();

      for (const handler of thinkingHandlers) {
        handler({ level: 'high', previousLevel: 'medium' }, mockCtx);
      }
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          thinkingByProfile: {
            balanced: {
              high: 'high',
              medium: 'high',
              low: 'high',
              micro: 'high',
            },
          },
        }),
      );
    });

    it('be ignored when router is not enabled', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.model = { provider: 'openai', id: 'gpt-4o' };

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      mockPi.appendEntry.mockClear();

      const thinkingHandlers = eventListeners.thinking_level_select || [];
      for (const handler of thinkingHandlers) {
        handler({ level: 'medium' }, mockCtx);
      }

      expect(mockPi.appendEntry).not.toHaveBeenCalled();
    });

    it('be ignored before initialization', () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();

      mockPi.appendEntry.mockClear();

      const thinkingHandlers = eventListeners.thinking_level_select || [];
      for (const handler of thinkingHandlers) {
        handler({ level: 'low' }, mockCtx);
      }

      expect(mockPi.appendEntry).not.toHaveBeenCalled();
    });
  });

  describe('restoreStateFromSession edge cases', () => {
    it('handle fresh session with no saved router-state entries', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.sessionManager.getBranch = () => [];

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      expect(mockPi.setModel).toHaveBeenCalled();
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'balanced',
        }),
      );
    });

    it('restore the last profile for a new startup session', async () => {
      stateMocks.loadLastRouterProfile.mockReturnValue('alternate');
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.modelRegistry.find = vi
        .fn()
        .mockImplementation((provider: string, id: string) => ({
          provider,
          id,
        }));

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({ reason: 'startup' }, mockCtx);
      }

      expect(mockPi.setModel).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'router', id: 'alternate' }),
      );
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'alternate',
        }),
      );
    });

    it('preserve an explicit CLI model selection', async () => {
      stateMocks.loadLastRouterProfile.mockReturnValue('alternate');
      routerExtension(mockPi);

      const originalArgv = process.argv;
      process.argv = [...originalArgv, '--model=router/balanced'];
      try {
        const mockCtx = buildMockCtx();
        mockCtx.sessionManager.getBranch = () => [
          {
            type: 'custom',
            customType: 'router-state',
            data: {
              enabled: true,
              selectedProfile: 'alternate',
              lastNonRouterModel: 'anthropic/claude-sonnet-4',
              timestamp: Date.now(),
            },
          },
        ];
        const sessionStartHandlers = eventListeners.session_start || [];
        for (const handler of sessionStartHandlers) {
          await handler({ reason: 'startup' }, mockCtx);
        }
      } finally {
        process.argv = originalArgv;
      }

      expect(stateMocks.loadLastRouterProfile).not.toHaveBeenCalled();
      expect(mockPi.setModel).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'router', id: 'balanced' }),
      );
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'balanced',
        }),
      );
    });

    it('not enable the router when Pi starts on a non-router model', async () => {
      stateMocks.loadLastRouterProfile.mockReturnValue('alternate');
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.model = { provider: 'openai', id: 'gpt-4o' };
      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({ reason: 'startup' }, mockCtx);
      }

      expect(stateMocks.loadLastRouterProfile).not.toHaveBeenCalled();
      expect(mockPi.setModel).not.toHaveBeenCalled();
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({ enabled: false }),
      );
    });

    it('ignore a last profile that is no longer configured', async () => {
      stateMocks.loadLastRouterProfile.mockReturnValue('removed');
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({ reason: 'startup' }, mockCtx);
      }

      expect(mockPi.setModel).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'router', id: 'balanced' }),
      );
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({ selectedProfile: 'balanced' }),
      );
    });

    it('prefer branch state over the cross-session profile', async () => {
      stateMocks.loadLastRouterProfile.mockReturnValue('alternate');
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            timestamp: Date.now(),
          },
        },
      ];

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({ reason: 'startup' }, mockCtx);
      }

      expect(mockPi.setModel).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'router', id: 'balanced' }),
      );
      expect(stateMocks.loadLastRouterProfile).not.toHaveBeenCalled();
    });

    it('handle failed model restoration (setModel returns false)', async () => {
      mockPi.setModel = vi.fn().mockResolvedValue(false);
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            pinByProfile: {},
            thinkingByProfile: {},
            timestamp: Date.now(),
          },
        },
      ];

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('Failed to restore router/balanced'),
        'warning',
      );

      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: false,
        }),
      );
    });

    it('handle router model unavailable in registry', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.modelRegistry.find = vi.fn().mockReturnValue(undefined);
      mockCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            pinByProfile: {},
            thinkingByProfile: {},
            timestamp: Date.now(),
          },
        },
      ];

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('Unable to restore router/balanced'),
        'warning',
      );

      expect(mockCtx.ui.setHiddenThinkingLabel).toHaveBeenCalled();

      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: false,
        }),
      );
    });

    it('migrate legacy pinTier field to pinByProfile', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            pinTier: 'medium',
            pinByProfile: {},
            thinkingByProfile: {},
            timestamp: Date.now(),
          },
        },
      ];

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          pinByProfile: expect.objectContaining({ balanced: 'medium' }),
        }),
      );
    });

    it('sync thinking level when lastDecision exists on successful restore', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      const decision = {
        profile: 'balanced',
        tier: 'high' as const,
        phase: 'planning' as const,
        targetProvider: 'openai',
        targetModelId: 'gpt-4o',
        targetLabel: 'openai/gpt-4o',
        reasoning: 'test',
        thinking: 'high' as const,
        timestamp: Date.now(),
      };
      mockCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            pinByProfile: {},
            thinkingByProfile: {},
            lastDecision: decision,
            timestamp: Date.now(),
          },
        },
      ];

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      expect(mockPi.setThinkingLevel).toHaveBeenCalledWith('high');
    });
  });

  describe('turn_end event', () => {
    it('persist state and update status but NOT restore model when router is not enabled', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.model = { provider: 'openai', id: 'gpt-4o' };

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      mockPi.setModel.mockClear();
      mockPi.appendEntry.mockClear();
      mockCtx.ui.setStatus.mockClear();

      const turnEndHandlers = eventListeners.turn_end || [];
      for (const handler of turnEndHandlers) {
        await handler({}, mockCtx);
      }

      expect(mockPi.setModel).not.toHaveBeenCalled();

      expect(mockCtx.ui.setStatus).toHaveBeenCalled();
    });
  });

  describe('persistState deduplication', () => {
    it('only call appendEntry once when state has not changed between turn_end calls', async () => {
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();

      const sessionStartHandlers = eventListeners.session_start || [];
      for (const handler of sessionStartHandlers) {
        await handler({}, mockCtx);
      }

      const modelSelectHandlers = eventListeners.model_select || [];
      for (const handler of modelSelectHandlers) {
        await handler(
          { model: { provider: 'router', id: 'balanced' } },
          mockCtx,
        );
      }

      mockPi.appendEntry.mockClear();

      const turnEndHandlers = eventListeners.turn_end || [];
      for (const handler of turnEndHandlers) {
        await handler({}, mockCtx);
      }
      const callsAfterFirst = mockPi.appendEntry.mock.calls.length;

      for (const handler of turnEndHandlers) {
        await handler({}, mockCtx);
      }
      const callsAfterSecond = mockPi.appendEntry.mock.calls.length;

      expect(callsAfterSecond).toBe(callsAfterFirst);
    });
  });

  describe('ensureInitializedFromContext', () => {
    it('initialize registry and context on first turn_start, but not overwrite on subsequent events', async () => {
      routerExtension(mockPi);

      const mockCtx1 = buildMockCtx();
      mockCtx1.cwd = '/mock/cwd1';

      const turnStartHandlers = eventListeners.turn_start || [];
      for (const handler of turnStartHandlers) {
        await handler({}, mockCtx1);
      }

      expect(mockCtx1.ui.setStatus).toHaveBeenCalled();
      mockCtx1.ui.setStatus.mockClear();

      const mockCtx2 = buildMockCtx();
      mockCtx2.cwd = '/mock/cwd2';
      const turnStartHandler = turnStartHandlers[0];
      if (!turnStartHandler) throw new Error('Missing turn_start handler');
      await turnStartHandler({}, mockCtx2);
      expect(mockCtx2.ui.setStatus).not.toHaveBeenCalled();
    });
  });
  describe('native session ownership fencing', () => {
    const ownedContext = (id: string) => {
      const ctx = buildMockCtx();
      Object.assign(ctx.sessionManager, { getSessionId: () => id });
      const registry = Object.assign(ctx.modelRegistry, {
        streamSimple: vi.fn<ExtensionContext['modelRegistry']['streamSimple']>(
          () => done(),
        ),
      });
      return { ...ctx, modelRegistry: registry };
    };
    const start = async (id: string, reason = 'new') => {
      const ctx = ownedContext(id);
      for (const handler of handlersFor('session_start'))
        await handler({ reason }, ctx);
      return ctx;
    };
    const invokeProvider = (
      provider: NonNullable<Parameters<ExtensionAPI['registerProvider']>[1]>,
      transport = 'explicit-transport',
    ) => {
      if (!provider.streamSimple) throw new Error('Missing stream');
      return provider
        .streamSimple(
          model('balanced', { provider: 'router' }),
          normalizeContext({
            messages: [{ role: 'user', content: 'implement', timestamp: 1 }],
          }),
          { sessionId: transport },
        )
        .result();
    };

    it.each(['new', 'resume', 'reload'])(
      'resets owner/cache on %s while preserving explicit transport session IDs',
      async (reason) => {
        routerExtension(mockPi);
        const old = await start('parent');
        const previousProvider = mockPi.registerProvider.mock.calls.at(-1)?.[1];
        const next = await start(
          reason === 'reload' ? 'parent' : 'child',
          reason,
        );
        const count = mockPi.appendEntry.mock.calls.length;
        expect((await invokeProvider(previousProvider)).stopReason).toBe(
          'aborted',
        );
        expect(mockPi.appendEntry.mock.calls.length).toBe(count);
        const provider = mockPi.registerProvider.mock.calls.at(-1)?.[1];
        expect((await invokeProvider(provider)).stopReason).toBe('stop');
        expect(
          vi.mocked(next.modelRegistry.streamSimple).mock.calls[0]?.[2]
            ?.sessionId,
        ).toBe('explicit-transport');
        expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
          ownerSessionId: reason === 'reload' ? 'parent' : 'child',
        });
        if (old !== next)
          expect(
            vi.mocked(old.modelRegistry.streamSimple),
          ).not.toHaveBeenCalled();
      },
    );

    it('does not restore foreign or legacy unowned state on a new child fork', async () => {
      routerExtension(mockPi);
      const ctx = ownedContext('child');
      ctx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            ownerSessionId: 'parent',
            enabled: true,
            selectedProfile: 'balanced',
            pinByProfile: { balanced: 'high' },
            accumulatedCost: 9,
            timestamp: 1,
          },
        },
      ];
      for (const handler of handlersFor('session_start'))
        await handler({ reason: 'fork' }, ctx);
      expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
        ownerSessionId: 'child',
        pinByProfile: {},
        accumulatedCost: 0,
      });
      ctx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            pinByProfile: { balanced: 'high' },
            accumulatedCost: 9,
            timestamp: 1,
          },
        },
      ];
      for (const handler of handlersFor('session_start'))
        await handler({ reason: 'fork' }, ctx);
      expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
        pinByProfile: {},
        accumulatedCost: 0,
      });
    });

    it('rejects foreign lifecycle events without changing parent UI, controls or persistence', async () => {
      routerExtension(mockPi);
      const parent = await start('parent');
      const child = ownedContext('child');
      const state = structuredClone(mockPi.appendEntry.mock.calls);
      const models = mockPi.setModel.mock.calls.length;
      for (const event of [
        'turn_start',
        'turn_end',
        'before_agent_start',
        'model_select',
        'thinking_level_select',
        'session_shutdown',
      ]) {
        for (const handler of handlersFor(event)) await handler({}, child);
      }
      expect(mockPi.appendEntry.mock.calls).toEqual(state);
      expect(mockPi.setModel.mock.calls.length).toBe(models);
      expect(child.ui.setStatus).not.toHaveBeenCalled();
      expect(
        (await invokeProvider(mockPi.registerProvider.mock.calls.at(-1)?.[1]))
          .stopReason,
      ).toBe('stop');
      expect(
        vi.mocked(parent.modelRegistry.streamSimple),
      ).toHaveBeenCalledOnce();
    });

    it('late advice completion after replacement cannot generate a baseline or mutate the new owner', async () => {
      stateMocks.advisors = {
        advisor: { enabled: true, model: 'typesafe/jev-latest' },
      };
      routerExtension(mockPi);
      const old = await start('parent');
      let finish: (() => void) | undefined;
      const classify = vi.fn<typeof old.modelRegistry.classify>(
        async (classifier, context) =>
          new Promise((resolve) => {
            finish = () => {
              const question = context.questions.route;
              const route =
                question?.type === 'choice'
                  ? (Object.keys(question.criteria).find((id) =>
                      id.startsWith('high|'),
                    ) ?? '')
                  : '';
              resolve({
                api: classifier.api,
                provider: classifier.provider,
                model: classifier.id,
                timestamp: 1,
                stopReason: 'stop',
                answers: {
                  route: {
                    type: 'choice',
                    choice: route,
                    confidence: 1,
                    probabilities: { [route]: 1 },
                  },
                },
              });
            };
          }),
      );
      old.modelRegistry.classify = classify;
      const pending = invokeProvider(
        mockPi.registerProvider.mock.calls.at(-1)?.[1],
      );
      await vi.waitFor(() => expect(classify).toHaveBeenCalledOnce());
      await start('child');
      expect((await pending).stopReason).toBe('aborted');
      const state = structuredClone(mockPi.appendEntry.mock.calls);
      finish?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockPi.appendEntry.mock.calls).toEqual(state);
      expect(vi.mocked(old.modelRegistry.streamSimple)).not.toHaveBeenCalled();
    });

    it('late charged generation completion after replacement cannot persist cost or start a fallback', async () => {
      routerExtension(mockPi);
      const old = await start('parent');
      // Use an open in-memory Pi stream that deliberately ignores cancellation.
      const stream = createAssistantMessageEventStream();
      const generate = vi.fn<ExtensionContext['modelRegistry']['streamSimple']>(
        () => stream,
      );
      Object.assign(old.modelRegistry, { streamSimple: generate });
      const pending = invokeProvider(
        mockPi.registerProvider.mock.calls.at(-1)?.[1],
      );
      await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
      await start('child');
      const state = structuredClone(mockPi.appendEntry.mock.calls);
      stream.push({
        type: 'error',
        reason: 'error',
        error: message({ stopReason: 'error' }),
      });
      stream.end();
      expect((await pending).stopReason).toBe('aborted');
      expect(mockPi.appendEntry.mock.calls).toEqual(state);
      expect(generate).toHaveBeenCalledOnce();
      expect(mockPi.appendEntry.mock.calls.at(-1)?.[1]).toMatchObject({
        accumulatedCost: 0,
      });
    });
  });
});
