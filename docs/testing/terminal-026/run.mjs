import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const pi = process.env.PI_TEST_BINARY;
assert.ok(
  pi?.startsWith('/'),
  'Set PI_TEST_BINARY to the absolute Pi 1.10.0 executable',
);
const tmux = process.env.TMUX_BINARY;
assert.ok(
  tmux?.startsWith('/'),
  'Set TMUX_BINARY to the absolute tmux executable',
);
const root = mkdtempSync('/tmp/router026-');
const cwd = join(root, 'project');
const agent = join(root, 'agent');
const env = {
  HOME: join(root, 'home'),
  TMPDIR: root,
  TMUX_TMPDIR: root,
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  SHELL: '/bin/sh',
  LANG: 'en_US.UTF-8',
  TERM: 'xterm-256color',
  PI_CODING_AGENT_DIR: agent,
  PI_OFFLINE: '1',
  PI_TELEMETRY: '0',
};
const exec = (file, args) =>
  execFileSync(file, args, { cwd, env, encoding: 'utf8', timeout: 5000 });
const socket = root.split('/').at(-1);
const mux = (...args) => exec(tmux, ['-L', socket, '-f', '/dev/null', ...args]);
const pane = 'probe:0.0';
const keys = (...args) => mux('send-keys', '-t', pane, ...args);
const screen = () => mux('capture-pane', '-p', '-t', pane);
const wait = async (text, present = true) => {
  const deadline = Date.now() + 5000;
  do {
    const view = screen();
    if (view.includes(text) === present) return view;
    await sleep(60);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${text}`);
};
const submit = async (line, text) => {
  // Bracketed paste avoids Enter accepting a completion instead of submitting.
  keys('-l', `\x1b[200~${line}\x1b[201~`);
  keys('Enter');
  return wait(text);
};
const press = async (text, ...sequence) => {
  keys(...sequence);
  return wait(text);
};
const close = async () => {
  keys('Escape');
  await wait('Router / probe', false);
};
const inspect = async (width) => {
  mux('resize-window', '-t', 'probe:0', '-x', String(width), '-y', '46');
  assert.equal(
    mux(
      'display-message',
      '-p',
      '-t',
      pane,
      '#{pane_width}x#{pane_height}',
    ).trim(),
    `${width}x46`,
  );
  await submit('/router', 'Router / probe');
  const tab = (n, name) =>
    press(width === 32 ? `${n}/5 ${name}` : `›${name}`, String(n));
  await tab(1, 'Now');
  await press('Model switch:', 'Tab', 'Enter');
  await press('Matrix cells · demand 2/3', 'Tab', 'Enter');
  await press('Esc close', 'Escape');
  await tab(2, 'Routes');
  await press('Activity overrides', 'Tab', 'Tab', 'Enter', 'End');
  await press('Declarations 2', 'Tab', 'Enter');
  await press('Esc close', 'Escape');
  await tab(3, 'Classifier');
  await wait('local-judge/choice');
  await press('Unique operations 7', 'End');
  await tab(4, 'Usage');
  await press('Unique advice requests: 7', 'Tab', 'Enter', 'End');
  await press('Inspect decisions', 'Tab', 'Enter');
  await wait('6 replay');
  await press('Esc close', 'Escape');
  await press('Inspect cache', 'Tab', 'Tab', 'Tab', 'Enter');
  await press('Esc close', 'Escape');
  await tab(5, 'Settings');
  await press('Baseline: auto', 'Tab', 'Tab', 'Tab', 'Enter');
  await tab(5, 'Settings');
  await press('›Confirm reset', 'BTab', 'BTab', 'Enter');
  if (width === 120) {
    keys('Escape');
    await wait('›Confirm reset', false);
    await wait('Router / probe');
  } else await press('Local learning reset ✓', 'Enter');
  await close();
  console.log(
    `${width}×46: five tabs, details, diagnostics, reset ${width === 120 ? 'cancelled' : 'confirmed'}`,
  );
};
const pathFromHere = (path) => fileURLToPath(new URL(path, import.meta.url));
let started = false;
try {
  for (const dir of [cwd, env.HOME, agent]) mkdirSync(dir);
  assert.equal(exec(pi, ['--version']).trim(), '1.10.0');
  const judge = 'local-judge/choice';
  writeFileSync(
    join(agent, 'model-router.json'),
    JSON.stringify({
      debug: true,
      ui: { statusLine: 'detailed' },
      advisor: { enabled: true, model: judge, reviewEveryRequests: 2 },
      models: {
        atlas: { model: 'local-a/atlas', capability: { medium: 2 } },
        birch: { model: 'local-b/birch', capability: { low: 3 } },
      },
      profiles: {
        probe: {
          advisor: { models: [judge] },
          activityPreset: 'off',
          medium: { model: 'atlas', thinking: 'medium' },
          low: { model: 'birch', thinking: 'low' },
        },
      },
    }),
  );
  mux(
    'new-session',
    '-d',
    '-s',
    'probe',
    '-x',
    '120',
    '-y',
    '46',
    '-c',
    cwd,
    pi,
    '--offline',
    '--no-approve',
    '--no-extensions',
    '--no-mcp',
    '--no-skills',
    '--no-context-files',
    '--no-prompt-templates',
    '--no-themes',
    '--session-dir',
    join(root, 'sessions'),
    '--tools',
    'local_echo',
    '-e',
    pathFromHere('fixture.ts'),
    '-e',
    pathFromHere('../../../extensions/index.ts'),
    '--model',
    'router/probe',
  );
  started = true;
  await wait('LOCAL ONLY');
  await wait('Router initialized with profiles: probe');
  await submit('first', 'G1 local-a/atlas medium C1 T0');
  await submit('/router', 'Engine: table (default)');
  await close();
  await submit('/router engine shadow', 'Engine: shadow (session)');
  await submit('second', 'G2 local-a/atlas medium C2 T0');
  await submit('/router', 'Would select after gates: low · local-b/birch');
  await close();
  await submit('/router engine auto', 'Engine: auto (session)');
  await submit('third', 'G3 local-b/birch low C3 T0');
  console.log('Table Atlas, Shadow Atlas (would select Birch), Auto Birch');
  await submit('/probe loop', 'Armed: 2');
  await submit('cycle', 'G6 local-b/birch low C5 T2');
  await submit('/router decisions', 'review only · selected');
  await wait('6 decisions · 1 review');
  await submit('/router effort up', 'Effort up queued');
  await submit('once', 'G7 local-a/atlas high C6 T2');
  await submit('normal', 'G8 local-b/birch low C7 T2');
  console.log('Two tool calls, one review, one-shot Atlas high then Birch low');
  await inspect(120);
  await inspect(32);
  mux('resize-window', '-t', 'probe:0', '-x', '120', '-y', '46');
  await submit(
    '/router decisions',
    '8 decisions · 1 review · 0 moves held · 0 replay captures',
  );
  await submit('/probe wait', 'Armed: wait');
  await submit('interrupt', 'Waiting G9');
  await press('= cancelled', 'Escape');
  await submit('/tree', 'Session Tree');
  await press('› • assistant: G2 local-a/atlas', 'G', '2');
  await press('→ No summary', 'Enter');
  await press('Navigated to selected point', 'Enter');
  await submit('/router decisions', '2 decisions · 0 reviews');
  await submit('/router', 'Engine: table (default)');
  await wait('local-a/atlas · effort medium');
  await close();
  // Check the strip separately: the inspector can show the right branch while
  // Pi still renders the widget from the abandoned branch. Finish reload too.
  try {
    await wait('▂▄▆ local-a/atlas · medium');
  } catch (error) {
    if (!screen().includes('▂▄ local-b/birch · low  = cancelled')) throw error;
    console.error('FAIL: strip retained cancelled Birch after /tree to Atlas');
    process.exitCode = 1;
  }
  await submit('branch', 'G10 local-a/atlas medium C9 T2');
  await submit('/router engine auto', 'Engine: auto (session)');
  await submit('/router effort up', 'Effort up queued');
  await submit('/reload', 'Reloaded keybindings');
  await submit('/router effort', 'Queued effort: none');
  await submit('/router engine', 'Engine: table (default)');
  await submit('/probe loop', 'Armed: 2');
  await submit('reloaded', 'G3 local-a/atlas medium C2 T2');
  console.log(
    'Interrupt, branch decisions and generation, reload and fresh loop checked',
  );
} finally {
  try {
    if (started) mux('kill-session', '-t', '=probe');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
