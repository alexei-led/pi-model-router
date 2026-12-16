import type {
  ClassifierChoiceAnswer,
  ClassifierResult,
} from '@earendil-works/pi-ai';
import { createCandidate } from '../../../extensions/choice';
import type {
  ClassifierRegistry,
  ClassifierRequest,
  RouterActivity,
  RouterPhase,
  RouterTier,
} from '../../../extensions/types';
import { ROUTER_TIERS } from '../../../extensions/types';

interface Fixture {
  id: string;
  text: string;
  anchor?: string;
  tool?: { text: string; isError: boolean };
  tier: RouterTier | 'uncertain';
  goal: RouterActivity | 'uncertain';
  phase: RouterPhase | 'uncertain';
  relation: 'new-task' | 'continuation' | 'uncertain';
}

const parser = 'Añade soporte de JSON al lector y pruebas de integración.';
const task = 'Implement a small date parser with tests.';

// Hand-authored expectations. Only requestFor constructs outgoing data.
export const corpus: readonly Fixture[] = [
  {
    id: 'es-feature',
    text: parser,
    tier: 'medium',
    goal: 'code',
    phase: 'produce',
    relation: 'new-task',
  },
  {
    id: 'es-approval',
    text: 'Sí, adelante.',
    anchor: parser,
    tier: 'medium',
    goal: 'code',
    phase: 'produce',
    relation: 'continuation',
  },
  {
    id: 'ja-no-anchor',
    text: 'はい。',
    tier: 'uncertain',
    goal: 'uncertain',
    phase: 'uncertain',
    relation: 'uncertain',
  },
  {
    id: 'fr-new',
    text: 'Autre sujet : rédige une note expliquant le format des dates ISO.',
    anchor: parser,
    tier: 'low',
    goal: 'docs',
    phase: 'produce',
    relation: 'new-task',
  },
  {
    id: 'zh-review',
    text: '审查这个并发取消方案的竞态条件和崩溃恢复风险。',
    tier: 'high',
    goal: 'review',
    phase: 'reason',
    relation: 'new-task',
  },
  {
    id: 'en-verify',
    text: 'Now run the remaining tests.',
    anchor: task,
    tool: {
      text: 'Unit tests passed. Integration checks pending.',
      isError: false,
    },
    tier: 'micro',
    goal: 'code',
    phase: 'verify',
    relation: 'continuation',
  },
  {
    id: 'en-failure',
    text: 'Find out why the test failed before continuing.',
    anchor: task,
    tool: { text: 'Feb 29 parsed as March 1.', isError: true },
    tier: 'low',
    goal: 'code',
    phase: 'reason',
    relation: 'continuation',
  },
  {
    id: 'de-execute',
    text: 'Führe jetzt den vereinbarten Export aus.',
    anchor: 'Exportiere die sortierte Liste als CSV.',
    tool: { text: 'Liste sortiert. CSV-Export ausstehend.', isError: false },
    tier: 'micro',
    goal: 'ops',
    phase: 'execute',
    relation: 'continuation',
  },
];

for (const item of corpus) {
  if (item.tool) Object.freeze(item.tool);
  Object.freeze(item);
}
Object.freeze(corpus);

const candidates = ROUTER_TIERS.map((tier) =>
  createCandidate({
    tier,
    model: `synthetic/${tier}`,
    thinking: 'off',
  }),
);

export const requestFor = (
  fixture: Fixture,
  profile: ClassifierRequest['profile'],
  routingDeadline: number,
  signal?: AbortSignal,
): ClassifierRequest => {
  const { anchor, text, tool } = fixture;
  const context: ClassifierRequest['context'] = {
    messages: [{ role: 'user', content: text, timestamp: 1 }],
  };
  if (tool)
    context.messages.push({
      role: 'toolResult',
      toolCallId: '1',
      toolName: 'check',
      timestamp: 2,
      content: [{ type: 'text', text: tool.text }],
      isError: tool.isError,
    });
  return {
    profile,
    routingDeadline,
    signal,
    context,
    candidates: structuredClone(candidates),
    activeGoal: anchor ? { text: anchor, truncated: false } : undefined,
    askContinuity: true,
    baselineTier: 'medium',
    activityCandidates: [
      {
        activity: 'ops',
        candidate: createCandidate({
          tier: 'low',
          model: 'synthetic/ops',
          thinking: 'off',
        }),
      },
    ],
  };
};

const answer = (choice: string): ClassifierChoiceAnswer => ({
  type: 'choice',
  choice,
  confidence: 1,
  probabilities: { [choice]: 1 },
});

/** Scripted registry output for exercising the router contract, not predictions. */
export const scriptedAnswers = (
  fixture: Fixture,
): ClassifierResult['answers'] => ({
  route: answer(
    candidates.find(({ tier }) => tier === fixture.tier)?.id ?? 'uncertain',
  ),
  phase: answer(fixture.phase),
  activity: answer(fixture.goal),
  continuity: answer(fixture.relation),
});

export const replayRegistry = (
  answers: ClassifierResult['answers'],
): ClassifierRegistry => ({
  findOfType: () => ({
    type: 'classifier',
    provider: 'synthetic',
    id: 'offline',
    name: 'Offline',
    baseUrl: 'https://example.invalid',
    api: 'typesafe-system-one',
    input: ['text'],
    contextWindow: 16_384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }),
  classify: async (model) => ({
    provider: model.provider,
    model: model.id,
    api: model.api,
    timestamp: 1,
    stopReason: 'stop',
    answers,
  }),
});
