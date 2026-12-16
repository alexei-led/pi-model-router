import {
  type AssistantMessage,
  calculateCost,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

// Disposable acceptance sandbox only. Neither provider has a network transport.
export default (pi: ExtensionAPI) => {
  let calls = 0;
  let classifications = 0;
  let tools = 0;
  let remaining = 0;
  let slow = false;
  pi.registerCommand('probe', {
    description: 'Arm two echo calls or one interruptible wait',
    handler: async (args, ctx) => {
      remaining = args === 'loop' ? 2 : 0;
      slow = args === 'wait';
      ctx.ui.notify(`Armed: ${slow ? 'wait' : remaining}`);
    },
  });
  pi.registerTool({
    name: 'local_echo',
    label: 'Local echo',
    description: 'Return a constant without I/O',
    parameters: Type.Object({}),
    execute: async () => {
      tools++;
      return {
        content: [{ type: 'text', text: 'echo-ok' }],
        details: undefined,
      };
    },
  });
  for (const [provider, id, rate] of [
    ['local-a', 'atlas', 4],
    ['local-b', 'birch', 1],
  ] as const) {
    pi.registerProvider(provider, {
      api: `${provider}-chat`,
      baseUrl: 'fixture://local',
      apiKey: 'in-process-only',
      models: [
        {
          id,
          name: id,
          input: ['text'],
          reasoning: true,
          contextWindow: 128000,
          maxTokens: 1024,
          cost: {
            input: rate,
            output: rate,
            cacheRead: rate / 10,
            cacheWrite: rate,
          },
        },
      ],
      streamSimple: (model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        const call = ++calls;
        const tool = remaining > 0;
        if (tool) remaining--;
        const message: AssistantMessage = {
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          responseModel: model.id,
          timestamp: Date.now(),
          content: [],
          stopReason: tool ? 'toolUse' : 'stop',
          usage: {
            input: 100,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 110,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        };
        calculateCost(model, message.usage);
        const finish = () => {
          clearTimeout(timer);
          options?.signal?.removeEventListener('abort', finish);
          if (options?.signal?.aborted) {
            message.stopReason = 'aborted';
            stream.push({ type: 'error', reason: 'aborted', error: message });
          } else {
            message.content = tool
              ? [
                  {
                    type: 'toolCall',
                    id: `echo-${call}`,
                    name: 'local_echo',
                    arguments: {},
                  },
                ]
              : [
                  {
                    type: 'text',
                    text: `G${call} ${model.provider}/${model.id} ${options?.reasoning ?? 'off'} C${classifications} T${tools}`,
                  },
                ];
            stream.push({
              type: 'done',
              reason: tool ? 'toolUse' : 'stop',
              message,
            });
          }
          stream.end();
        };
        stream.push({ type: 'start', partial: message });
        if (slow) {
          const delta = `Waiting G${call}`;
          message.content = [{ type: 'text', text: delta }];
          stream.push({
            type: 'text_start',
            contentIndex: 0,
            partial: message,
          });
          stream.push({
            type: 'text_delta',
            contentIndex: 0,
            delta,
            partial: message,
          });
        }
        const timer = setTimeout(finish, slow ? 10000 : 100);
        slow = false;
        if (options?.signal?.aborted) finish();
        else options?.signal?.addEventListener('abort', finish, { once: true });
        return stream;
      },
    });
  }
  pi.registerProvider('local-judge', {
    apiKey: 'in-process-only',
    models: [
      {
        type: 'classifier',
        id: 'choice',
        name: 'Local choice',
        api: 'local-choice',
        baseUrl: 'fixture://local',
        input: ['text'],
        contextWindow: 65536,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    classifiers: {
      'local-choice': {
        classify: async (model, context) => {
          classifications++;
          const q = context.questions.route;
          const choice =
            q?.type === 'choice'
              ? Object.keys(q.criteria).find((key) => key.startsWith('medium|'))
              : undefined;
          if (!choice) throw new Error('Expected medium route');
          return {
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: Date.now(),
            stopReason: 'stop',
            answers: {
              route: {
                type: 'choice',
                choice,
                confidence: 1,
                probabilities: { [choice]: 1 },
              },
            },
          };
        },
      },
    },
  });
  pi.on('session_start', (_event, ctx) =>
    ctx.ui.setStatus('probe', 'LOCAL ONLY'),
  );
};
