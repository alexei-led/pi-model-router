import { expect, it, vi } from 'vitest';
import { consume, events, failure, message, required } from './test/fixtures';
import { enableAdvisors, setup, userContext } from './test/provider-harness';

const generation = async (
  fields: Parameters<typeof message>[0],
  prior = message({ model: 'small' }),
  lookupThrows = false,
) => {
  const s = setup();
  for (const target of s.models)
    target.cost = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 };
  if (lookupThrows) {
    const find = s.registry.find;
    s.registry.find = (provider, id) => {
      if (id === 'blocked') throw new Error('unavailable');
      return find(provider, id);
    };
  }
  const response = message({ thinkingLevel: 'high', ...fields });
  s.delegate.mockReturnValueOnce(
    events({ type: 'done', reason: 'stop', message: response }),
  );
  const { result } = await consume(
    s.stream({ messages: [prior, ...userContext('next', 2).messages] }),
  );
  expect(result).toEqual(response);
  expect(s.delegate).toHaveBeenCalledOnce();
  expect(s.state.accumulatedCost).toBe(0.01);
  expect(s.state.lastDecision).toMatchObject({
    targetLabel: 'test/primary',
    isFallback: false,
  });
  const diagnostics = required(s.state.lastDecision?.generation);
  expect(diagnostics).toMatchObject({
    reportedCostUsd: 0.01,
    costSource: 'pi-usage-estimate',
    attempts: 1,
  });
  return { s, diagnostics };
};

it.each([{}, { responseModel: 'primary' }])(
  'keeps effort and cache scenarios for matched native output %j',
  async (fields) => {
    const { diagnostics, s } = await generation(fields);
    expect(diagnostics.delegatedThinking).toBe(s.state.lastDecision?.thinking);
    expect(diagnostics.messageThinking).toBe('high');
    expect(diagnostics.generationDurationMs).toEqual(expect.any(Number));
    expect(diagnostics.reportedModel).toBe(fields.responseModel);
    expect(diagnostics.modelMismatch).toBeUndefined();
    expect(diagnostics.shadow?.previousModel).toBe('test/small');
  },
);

it.each([
  { responseModel: 'fallback' },
  { responseModel: 'HIDDEN-unregistered' },
  { responseModel: 'HIDDEN\nunsafe' },
  { responseModel: 'HIDDEN'.repeat(60) },
  { responseModel: '' },
  { responseModel: 'blocked' },
  { provider: 'HIDDEN-provider', responseModel: 'primary' },
  { model: 'HIDDEN-model' },
])(
  'does not reattribute or replay on identity ambiguity %j',
  async (fields) => {
    const { s, diagnostics } = await generation(
      fields,
      undefined,
      fields.responseModel === 'blocked',
    );
    expect(diagnostics.modelMismatch).toBe(true);
    expect(diagnostics.generationDurationMs).toBeUndefined();
    expect(diagnostics.reportedModel).toBe(
      fields.responseModel === 'fallback' ? 'fallback' : undefined,
    );
    expect(diagnostics.shadow).toBeUndefined();
    expect(diagnostics.delegatedThinking).toBeUndefined();
    expect(diagnostics.messageThinking).toBeUndefined();
    expect(
      JSON.stringify(s.actions.recordDebugDecision.mock.calls),
    ).not.toContain('HIDDEN');
    expect(JSON.stringify(s.state.lastDecision)).not.toContain('HIDDEN');
  },
);

it('does not use a prior response mismatch for the switch cache scenario', async () => {
  const { diagnostics } = await generation(
    {},
    message({ model: 'small', responseModel: 'unknown' }),
  );
  expect(diagnostics.shadow).toBeUndefined();
  expect(diagnostics.messageThinking).toBe('high');
});

it('checks against the delegated fallback and sums usage without repricing', async () => {
  const s = setup();
  s.delegate.mockReturnValueOnce(failure()).mockReturnValueOnce(
    events({
      type: 'done',
      reason: 'stop',
      message: message({ model: 'fallback', responseModel: 'primary' }),
    }),
  );
  await consume(s.stream());
  expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
    'primary',
    'fallback',
  ]);
  expect(s.state.lastDecision).toMatchObject({
    targetLabel: 'test/fallback',
    isFallback: true,
    generation: {
      attempts: 2,
      reportedCostUsd: 0.02,
      modelMismatch: true,
      reportedModel: 'primary',
    },
  });
  expect(s.state.accumulatedCost).toBe(0.02);
});

it('does not apply classifier masking to generation', async () => {
  const s = setup();
  enableAdvisors(s);
  const original = 'Synthetic task\napi_key=HIDDEN';
  await consume(s.stream(userContext(original)));
  expect(vi.mocked(s.registry.classify)).toHaveBeenCalledOnce();
  expect(
    JSON.stringify(vi.mocked(s.registry.classify).mock.calls[0]?.[1]),
  ).not.toContain('HIDDEN');
  expect(s.delegate.mock.calls[0]?.[1].messages[0]?.content).toBe(original);
});

it('does not record physical timing for an opaque virtual target', async () => {
  const s = setup();
  required(s.registry.find('test', 'primary')).api = 'pi-virtual';
  s.delegate.mockReturnValueOnce(
    events({
      type: 'done',
      reason: 'stop',
      message: message({ model: 'primary' }),
    }),
  );
  await consume(s.stream(userContext('next', 2)));
  expect(
    required(s.state.lastDecision?.generation).generationDurationMs,
  ).toBeUndefined();
});

it('does not retain timing for a successful retry', async () => {
  const s = setup();
  s.delegate.mockReturnValueOnce(failure()).mockReturnValueOnce(
    events({
      type: 'done',
      reason: 'stop',
      message: message({ model: 'fallback' }),
    }),
  );
  await consume(s.stream());
  const diagnostics = required(s.state.lastDecision?.generation);
  expect(diagnostics.attempts).toBe(2);
  expect(diagnostics.modelMismatch).toBeUndefined();
  expect(diagnostics.generationDurationMs).toBeUndefined();
});
