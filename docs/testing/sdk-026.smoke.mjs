import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const checkout = (path) =>
  fileURLToPath(new URL(`../../${path}`, import.meta.url));
const extension = checkout('extensions/index.ts');
const hosts = [
  ['minimum', '1.1.0', process.env.PI_MIN_BINARY],
  ['lockfile', '1.5.2', checkout('node_modules/.bin/pi')],
  ['installed', '1.10.0', process.env.PI_TEST_BINARY],
];
const commands = [
  'status',
  'engine shadow',
  'status',
  'engine auto',
  'status',
  'engine default',
  'status',
];
const requests = [
  { id: 'startup', type: 'get_state' },
  { id: 'commands', type: 'get_commands' },
  ...commands.map((command, index) => ({
    id: `cmd-${index}`,
    type: 'prompt',
    message: `/router ${command}`,
  })),
  { id: 'history', type: 'get_messages' },
];

const verify = (events) => {
  const replies = events.filter((event) => event.type === 'response');
  assert.equal(replies.length, requests.length);
  for (const { id, type } of requests) {
    const reply = replies.find((event) => event.id === id);
    assert.equal(reply?.command, type, id);
    assert.equal(reply.success, true, id);
    if (type === 'prompt') assert.equal(reply.data.disposition, 'handled', id);
    if (type === 'get_state') {
      assert.equal(reply.data.model.provider, 'router');
      assert.equal(reply.data.model.id, 'smoke026');
    }
    if (type === 'get_commands') {
      const { commands } = reply.data;
      assert.deepEqual(
        commands.map((cmd) => cmd.name),
        ['router'],
      );
      assert.equal(commands[0].source, 'extension');
      assert.equal(commands[0].sourceInfo.path, extension);
    }
    if (type === 'get_messages') assert.deepEqual(reply.data.messages, []);
  }
  assert.deepEqual(
    events.filter((event) =>
      ['agent_start', 'tool_execution_start', 'extension_error'].includes(
        event.type,
      ),
    ),
    [],
  );
  const notices = events.filter(
    (event) =>
      event.type === 'extension_ui_request' && event.method === 'notify',
  );
  assert.equal(notices.length, commands.length);
  const states = [
    'table (default)',
    'shadow (session)',
    'auto (session)',
    'table (default)',
  ];
  for (const [index, state] of states.entries()) {
    const status = notices[index * 2];
    assert.equal(status.notifyType, 'info');
    assert.match(
      status.message,
      /^Router on\nProfile smoke026 · available: smoke026\n/u,
    );
    assert.ok(status.message.includes(`Engine: ${state}\n`), status.message);
    if (index > 0) {
      const change = notices[index * 2 - 1];
      assert.equal(change.notifyType, 'info');
      assert.equal(change.message, `Engine: ${state}`);
    }
  }
};

for (const [name, version, binary] of hosts) {
  test(`${name} Pi ${version}: checkout RPC status and engine round trip`, () => {
    assert.ok(
      binary && isAbsolute(binary),
      `Supply an absolute ${name} Pi path`,
    );
    const home = mkdtempSync(join(tmpdir(), 'router-sdk-026-'));
    const cwd = join(home, 'workspace');
    const agent = join(home, 'agent');
    const run = (args, input = '') => {
      const sandbox = process.platform === 'darwin';
      const result = spawnSync(
        sandbox ? '/usr/bin/sandbox-exec' : binary,
        sandbox
          ? ['-p', '(version 1)(allow default)(deny network*)', binary, ...args]
          : args,
        {
          cwd,
          env: {
            PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
            HOME: home,
            TMPDIR: home,
            PI_CODING_AGENT_DIR: agent,
            PI_OFFLINE: '1',
            PI_TELEMETRY: '0',
          },
          input,
          encoding: 'utf8',
          timeout: 15_000,
          killSignal: 'SIGKILL',
          maxBuffer: 256 * 1024,
        },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      return result.stdout.trim();
    };
    try {
      mkdirSync(cwd);
      mkdirSync(agent);
      writeFileSync(
        join(agent, 'model-router.json'),
        JSON.stringify({
          profiles: { smoke026: { medium: { model: 'test/never-called' } } },
        }),
      );
      assert.equal(run(['--version']), version);
      const output = run(
        [
          '--offline',
          '--no-mcp',
          '--no-tools',
          '--no-session',
          '--no-extensions',
          '--no-skills',
          '--no-prompt-templates',
          '--no-themes',
          '--no-context-files',
          '--no-approve',
          '--extension',
          extension,
          '--model',
          'router/smoke026',
          '--mode',
          'rpc',
        ],
        `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`,
      );
      verify(output.split('\n').map((line) => JSON.parse(line)));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
