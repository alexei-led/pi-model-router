import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import autoBalanced from '../docs/examples/router-026/auto-balanced.json';
import {
  mergeConfig,
  normalizeConfig,
  normalizeTierConfig,
  projectRouterConfig,
} from './config';
import { ROUTER_COMMANDS } from './constants';
import { isObjectRecord } from './domain';
import { movementDefaults } from './engine/movement';
import { modelMetadata } from './model-metadata';
import { effectivePolicy, modeForProfile } from './modes';
import { required } from './test/fixtures';

const jsonExamples = (path: string) =>
  [
    ...readFileSync(new URL(path, import.meta.url), 'utf8').matchAll(
      /```json\n([\s\S]*?)\n```/gu,
    ),
  ].map((match) => {
    const value: unknown = JSON.parse(required(match[1]));
    if (!isObjectRecord(value)) throw new Error('Expected an object example');
    return value;
  });

it('the first-profile guide produces a recognized preset without enabling external advice', () => {
  const { config, warnings } = normalizeConfig(
    required(jsonExamples('../docs/user-guide.md')[0]),
  );
  expect(warnings).toEqual([]);
  expect(config.profiles.auto).toMatchObject({
    activityPresetFamily: 'openai',
    baselineTier: 'medium',
    medium: { model: 'openai-codex/gpt-6.1-terra', thinking: 'medium' },
  });
  expect(config.advisor?.enabled).not.toBe(true);
});

it('the Shadow walkthrough enables only the named classifier on the example and keeps its rated docs route', () => {
  const [, activation, metadata] = jsonExamples('../docs/user-guide.md');
  const raw = mergeConfig(autoBalanced, required(activation));
  const { config, warnings } = normalizeConfig(raw);
  expect(warnings).toEqual([]);
  const model = autoBalanced.advisor.model;
  expect(config.advisor).toMatchObject({ enabled: true, model });
  expect(config.profiles.balanced).toMatchObject({
    engine: 'shadow',
    mode: 'balanced',
    advisor: { models: [model] },
    activities: {
      docs: {
        low: { model: 'openai-codex/gpt-6-luna', thinking: 'medium' },
      },
    },
  });
  expect(config.models?.operatorLuna?.capability?.medium).toEqual({ docs: 2 });

  const fragment = required(metadata);
  const restricted = normalizeConfig(mergeConfig(raw, fragment));
  expect(restricted.warnings).toEqual([]);
  expect(restricted.config.profiles.balanced?.coldCreditCapUsd).toBe(0.1);
  expect(
    modelMetadata(restricted.config, 'openai-codex/gpt-6.1-terra'),
  ).toMatchObject({
    billing: 'credits',
    autoUse: { cost: 'recovery-only', balanced: 'normal', quality: 'excluded' },
    cache: { mode: 'automatic', lifetimeMs: 300000, lookbackRequests: 4 },
    capability: { medium: { default: 2, review: 2.5 } },
  });

  const project = projectRouterConfig(
    mergeConfig(required(activation), fragment),
    [],
  );
  expect(normalizeConfig(mergeConfig(autoBalanced, project)).config).toEqual(
    normalizeConfig(autoBalanced).config,
  );
});

it('the user guide covers the command and completion signatures', () => {
  const guide = readFileSync(
    new URL('../docs/user-guide.md', import.meta.url),
    'utf8',
  );
  const commands = [...guide.matchAll(/^\| `\/router ([^`]+)`/gmu)].map(
    (match) => required(match[1]).replaceAll('\\|', '|'),
  );
  expect(new Set(commands)).toEqual(
    new Set(ROUTER_COMMANDS.map(({ name, args }) => `${name} ${args}`.trim())),
  );
});

it('the mode guide lists the movement defaults in votes, mass and successful requests', () => {
  const guide = readFileSync(
    new URL('../docs/routing-modes.md', import.meta.url),
    'utf8',
  );
  for (const [mode, { up, down, mass, dwell }] of Object.entries(
    movementDefaults,
  )) {
    expect(guide).toContain(
      `| \`${mode}\` | ${up} | ${down} | ${mass.toFixed(2)} | ${dwell} |`,
    );
  }
});

it('activity-tuning examples change effort, reset a cell and independently disable presets or routing', () => {
  const base = required(jsonExamples('../docs/user-guide.md')[0]);
  const examples = jsonExamples('../docs/activity-routing.md');
  const tuned = normalizeConfig(mergeConfig(base, required(examples[0])));
  expect(tuned.warnings).toEqual([]);
  expect(tuned.config.profiles.auto?.activities?.debug?.medium).toMatchObject({
    model: 'openai-codex/gpt-6.1-terra',
    thinking: 'high',
  });
  expect(
    normalizeTierConfig(required(examples[1]), 'auto/debug', 'medium', []),
  ).toMatchObject({ model: 'openai-codex/gpt-6.2-sol', thinking: 'xhigh' });
  const reset = normalizeConfig(mergeConfig(base, required(examples[2])));
  expect(reset.warnings).toEqual([]);
  expect(reset.config.profiles.auto?.activities?.ops?.medium).toBeUndefined();
  expect(reset.config.profiles.auto?.activities?.debug?.medium).toBeDefined();
  const optedOut = normalizeConfig(mergeConfig(base, required(examples[3])));
  expect(optedOut.warnings).toEqual([]);
  expect(optedOut.config.profiles.auto?.activities).toBeUndefined();
  const off = normalizeConfig(mergeConfig(base, required(examples[4])));
  expect(off.warnings).toEqual([]);
  expect(off.config.activityRouting).toBe('off');
  expect(off.config.profiles.auto?.activities?.debug?.medium).toBeDefined();
});

it('routing-mode examples set profile/project precedence and a user-owned policy patch', () => {
  const base = required(jsonExamples('../docs/user-guide.md')[0]);
  const examples = jsonExamples('../docs/routing-modes.md');
  const modeTargets = normalizeConfig({
    profiles: { example: { medium: required(examples[0]) } },
  });
  expect(modeTargets.warnings).toEqual([]);
  expect(
    modeTargets.config.profiles.example?.medium?.modeRoutes?.cost?.model,
  ).toBe('valar/deepseek-ai/DeepSeek-V4.1-Flash-1017');
  const profile = normalizeConfig(mergeConfig(base, required(examples[1])));
  expect(profile.warnings).toEqual([]);
  expect(modeForProfile(profile.config, 'auto', undefined)).toEqual({
    mode: 'quality',
    source: 'profile',
  });
  const project = normalizeConfig(
    mergeConfig(
      mergeConfig(base, required(examples[1])),
      projectRouterConfig(required(examples[2]), []),
    ),
  );
  expect(project.warnings).toEqual([]);
  expect(modeForProfile(project.config, 'auto', undefined)).toEqual({
    mode: 'cost',
    source: 'project',
  });
  expect(modeForProfile(project.config, 'auto', 'balanced')).toEqual({
    mode: 'balanced',
    source: 'session',
  });
  const policy = normalizeConfig(mergeConfig(base, required(examples[3])));
  expect(policy.warnings).toEqual([]);
  expect(effectivePolicy(policy.config, 'cost')).toMatchObject({
    costSensitivity: 0.7,
    escalationHoldTurns: 0,
  });
  expect(effectivePolicy(policy.config, 'quality').escalationHoldTurns).toBe(4);
});
