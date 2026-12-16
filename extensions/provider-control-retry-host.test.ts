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

it('Pi retries the same keyed user twice, with a fresh omission per failed dispatch', async () => {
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
  const attempts: [string, number][] = [];
  runtime.registerProvider('local', {
    api: 'local-chat',
    baseUrl: 'fixture://local',
    apiKey: 'synthetic-only',
    models: ['base', 'deep'].map((id) =>
      model(id, { provider: 'local', api: 'local-chat' }),
    ),
    streamSimple: (target) => {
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
      return attempts.length <= 2
        ? events({
            type: 'error',
            reason: 'error',
            error: {
              ...reply,
              content: [],
              stopReason: 'error',
              errorMessage: 'fetch failed',
            },
          })
        : events({ type: 'done', reason: 'stop', message: reply });
    },
  });
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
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
  await session.prompt('maxthink trace this');
  expect(attempts).toEqual([
    ['deep', 0],
    ['deep', 1],
    ['deep', 2],
  ]);
});
