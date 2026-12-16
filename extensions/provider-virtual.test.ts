import { describe, expect, it } from 'vitest';
import { createRequestEconomics } from './provider-economics';
import { createProviderLearning } from './provider-learning';
import { consume, failure, required } from './test/fixtures';
import { setup, userContext } from './test/provider-harness';
import type { ModelDefinition, RoutingEngine } from './types';

const fixture = (
  engine: RoutingEngine,
  restriction?: Partial<ModelDefinition>,
) => {
  const s = setup();
  const config = s.state.currentConfig;
  const profile = required(config.profiles.balanced);
  profile.engine = engine;
  // This physical model need not itself be in the routing matrix.
  if (restriction)
    config.models = { physical: { model: 'other/physical', ...restriction } };
  const virtual = (id: string) => {
    required(s.registry.find('test', id)).api = 'pi-virtual';
  };
  const turn = async () => (await consume(s.stream())).result;
  const snapshot = () => required(s.state.lastDecision?.engine);
  return { ...s, config, profile, virtual, turn, snapshot };
};

const restrictions = [
  { autoUse: { balanced: 'excluded' } },
  { autoUse: { balanced: 'recovery-only' } },
  { billing: 'credits' },
] as const;

describe('opaque Pi virtual targets', () => {
  it.each(['table', 'shadow', 'auto'] as const)(
    'removes a virtual primary from the %s matrix even on fresh history under isolation',
    async (engine) => {
      const s = fixture(engine, { requiresOwnHistory: true });
      s.virtual('primary');
      expect((await s.turn()).model).toBe('fallback');
      expect(s.snapshot().routes.map(({ pair }) => pair.model)).not.toContain(
        'test/primary',
      );
      expect(s.delegate).toHaveBeenCalledOnce();
    },
  );

  it.each(restrictions)(
    'rejects virtual pins and retries under Auto %j',
    async (restriction) => {
      const s = fixture('auto', restriction);
      s.profile.coldCreditCapUsd = 1;
      s.virtual('primary');
      s.virtual('fallback');
      expect((await s.turn()).stopReason).toBe('error');
      expect(s.delegate).not.toHaveBeenCalled();
      delete s.state.pinnedTierByProfile.balanced;
      expect((await s.turn()).model).toBe('small');
      expect(s.snapshot().input.candidates.map((c) => c.tier)).toEqual(['low']);
      required(s.registry.find('test', 'primary')).api = 'openai-completions';
      s.state.pinnedTierByProfile.balanced = 'medium';
      s.delegate.mockReturnValueOnce(failure());
      expect((await s.turn()).stopReason).toBe('error');
      expect(s.delegate.mock.calls.map(([target]) => target.id)).toEqual([
        'small',
        'primary',
      ]);
    },
  );

  it.each(restrictions)(
    'preserves Table execution but excludes the opaque Shadow hypothetical under %j',
    async (restriction) => {
      for (const engine of ['table', 'shadow'] as const) {
        const s = fixture(engine, restriction);
        s.profile.coldCreditCapUsd = 0;
        s.virtual('primary');
        expect((await s.turn()).model).toBe('primary');
        expect(s.delegate).toHaveBeenCalledOnce();
        if (engine === 'shadow') {
          expect(s.snapshot().result.shadow).toEqual({
            proposedId: s.snapshot().input.tableId,
            reason:
              'autoUse' in restriction
                ? restriction.autoUse.balanced
                : 'excluded',
          });
        }
      }
    },
  );

  it.each(['table', 'shadow', 'auto'] as const)(
    'preserves unrestricted virtual entries in %s',
    async (engine) => {
      const s = fixture(engine);
      s.virtual('primary');
      expect((await s.turn()).model).toBe('primary');
      s.config.models = {
        other: {
          model: 'other/physical',
          requiresOwnHistory: false,
          autoUse: { balanced: 'normal', cost: 'excluded' },
        },
      };
      s.profile.coldCreditCapUsd = 0;
      expect((await s.turn()).model).toBe('primary');
      delete s.profile.coldCreditCapUsd;
      s.config.models.other = { model: 'other/physical', billing: 'credits' };
      s.virtual('fallback');
      s.delegate.mockReturnValueOnce(failure());
      expect((await s.turn()).model).toBe('fallback');
    },
  );

  it('uses current catalog identity, mode and the strictest applicable Auto rule', () => {
    const { config, profile, virtual, registry, models } = fixture('auto', {
      autoUse: { balanced: 'recovery-only', cost: 'excluded' },
    });
    const context = userContext();
    const ticket = createProviderLearning().begin({
      config,
      policy: 'auto',
      identity: { branch: [] },
      context,
      nowMs: 0,
    });
    const { admit } = createRequestEconomics({
      config,
      profile,
      ticket,
      context,
      contextTokens: 1,
      engine: 'auto',
      find: registry.find,
    });
    const pair = {
      model: 'test/primary',
      tier: 'medium',
      thinking: 'medium',
    } as const;
    expect(admit(pair, 'cost', false)).toBe(true);
    virtual('primary');
    expect(admit(pair, 'quality', false)).toBe(true);
    expect(admit(pair, 'cost', true)).toBe(false);
    expect(admit(pair, 'balanced', true)).toBe(true);
    required(config.models).credits = {
      model: 'other/metered',
      billing: 'credits',
    };
    profile.coldCreditCapUsd = 0;
    expect(admit(pair, 'balanced', true)).toBe(false);
    delete profile.coldCreditCapUsd;
    models.splice(0);
    expect(admit(pair, 'quality', false)).toBe(false);
  });

  it.each(['table', 'shadow', 'auto'] as const)(
    'rechecks a newly virtual primary and changed isolation before retry in %s',
    async (engine) => {
      const s = fixture(engine, { requiresOwnHistory: true });
      s.actions.beginRequest.mockReturnValue(({ stage }) => {
        if (stage === 'generating') s.virtual('primary');
      });
      expect((await s.turn()).model).toBe('fallback');
      expect(
        s.snapshot().routes.some(({ pair }) => pair.model === 'test/primary'),
      ).toBe(true);
      expect(s.delegate).toHaveBeenCalledOnce();
      const retry = fixture(engine);
      retry.virtual('fallback');
      retry.delegate.mockImplementationOnce(() => {
        retry.config.models = {
          other: { model: 'other/physical', requiresOwnHistory: true },
        };
        return failure();
      });
      expect((await retry.turn()).stopReason).toBe('error');
      expect(retry.delegate).toHaveBeenCalledOnce();
    },
  );

  it.each(['excluded', 'stale', 'aborted'] as const)(
    'does not dispatch an opaque Auto retry after %s',
    async (change) => {
      const s = fixture('auto');
      s.virtual('fallback');
      const controller = new AbortController();
      s.delegate.mockImplementationOnce(() => {
        if (change === 'excluded')
          s.config.models = {
            other: {
              model: 'other/physical',
              autoUse: { balanced: 'excluded' },
            },
          };
        if (change === 'stale')
          s.state.currentConfig = structuredClone(s.config);
        if (change === 'aborted') controller.abort();
        return failure();
      });
      const { result } = await consume(
        s.stream(userContext(), controller.signal),
      );
      expect(result.stopReason).toBe(
        change === 'excluded' ? 'error' : 'aborted',
      );
      expect(s.delegate).toHaveBeenCalledOnce();
    },
  );
});
