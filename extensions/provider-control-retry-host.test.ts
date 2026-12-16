import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import routerExtension from './index';
import { events, message, model } from './test/fixtures';
import { tempDirectory } from './test/temp-directory';

const runHost = async (overflow: boolean) => {
  const cwd = tempDirectory();
  vi.stubEnv('PI_OFFLINE', '1');
  vi.stubEnv('PI_CODING_AGENT_DIR', cwd);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  writeFileSync(
    join(cwd, 'model-router.json'),
    JSON.stringify({
      profiles: {
        auto: {
          medium: { model: 'local/base' },
          high: { model: 'local/deep' },
        },
      },
    }),
  );
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(cwd, 'catalog.json'),
    refreshOnCreate: false,
  });
  const manager = SessionManager.inMemory(cwd);
  if (overflow) {
    for (const text of ['older', 'recent']) {
      manager.appendMessage({
        role: 'user',
        content: `${text} ${'history '.repeat(900)}`,
        timestamp: Date.now(),
      });
      manager.appendMessage(message({ provider: 'local', model: 'base' }));
    }
  }
  const attempts: [string, number][] = [];
  const prompt = 'maxthink trace this';
  let retryTail: unknown;
  runtime.registerProvider('local', {
    api: 'local-chat',
    baseUrl: 'fixture://local',
    apiKey: 'synthetic-only',
    models: ['base', 'deep'].map((id) =>
      model(id, { provider: 'local', api: 'local-chat' }),
    ),
    streamSimple: (target, context) => {
      if (manager.getBranch().some((entry) => entry.type === 'compaction'))
        retryTail = context.messages.at(-1);
      const omissions = manager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === 'context_edit' && entry.replacement === null,
        );
      attempts.push([target.id, omissions.length]);
      const reply = message({
        provider: 'local',
        model: target.id,
        api: target.api,
      });
      return attempts.length <= (overflow ? 1 : 2)
        ? events({
            type: 'error',
            reason: 'error',
            error: {
              ...reply,
              content: [],
              stopReason: 'error',
              errorMessage: overflow
                ? '400 prompt is too long'
                : 'fetch failed',
            },
          })
        : events({ type: 'done', reason: 'stop', message: reply });
    },
  });
  const settingsManager = SettingsManager.inMemory({
    compaction: {
      enabled: overflow,
      reserveTokens: 1024,
      keepRecentTokens: 1500,
    },
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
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
    extensionFactories: [routerExtension],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    resourceLoader: loader,
    modelRuntime: runtime,
    settingsManager,
    sessionManager: manager,
    noTools: 'builtin',
    model: model('auto', { provider: 'router', api: 'router-local-api' }),
  });
  onTestFinished(() => session.dispose());
  await session.bindExtensions({
    mode: 'print',
    onError: (error) => {
      throw new Error(error.error);
    },
  });
  await session.prompt(prompt);
  if (overflow)
    expect(retryTail).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    });
  return { attempts, branch: manager.getBranch() };
};

it('Pi retries the same keyed user twice, with a fresh omission per failed dispatch', async () => {
  const { attempts } = await runHost(false);
  expect(attempts).toEqual([
    ['deep', 0],
    ['deep', 1],
    ['deep', 2],
  ]);
});

it('Pi preserves maxthink only for the retry after automatic overflow compaction', async () => {
  const { attempts, branch } = await runHost(true);
  expect(branch.filter((entry) => entry.type === 'compaction')).toHaveLength(1);
  expect(attempts).toEqual([
    ['deep', 0],
    ['base', 1], // Pi's history summary
    ['deep', 1],
  ]);
});
