import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { type Component, type TUI, visibleWidth } from '@earendil-works/pi-tui';
import { describe, expect, it, vi } from 'vitest';
import { required } from '../test/fixtures';
import type {
  RouterUIAdapters,
  RouterUIRoute,
  RouterUISnapshot,
} from '../types';
import { openRouterQuickPanel } from './quick';

const actual: RouterUIRoute = {
  provider: 'test',
  model: 'large',
  tier: 'high',
  thinking: 'medium',
};

const snapshot: RouterUISnapshot = {
  profile: 'demo',
  lifecycle: 'idle',
  actual,
  mode: { mode: 'balanced', source: 'default' },
  policySources: {
    costHorizon: 'config',
    costSensitivity: 'config',
    strongAdviceConfidence: 'config',
  },
  controls: {
    pin: 'auto',
    baseline: 'auto',
    budget: undefined,
    advisor: undefined,
    timeout: 2000,
    reviewEveryRequests: 4,
    costHorizon: 5,
    costSensitivity: 0.5,
    strongAdviceConfidence: 0.9,
    thinkingHigh: undefined,
    thinkingMedium: undefined,
    thinkingLow: undefined,
    thinkingMicro: undefined,
  },
  eligible: { high: actual },
  activityRouting: 'on',
  activityCells: [],
  routeCells: [],
  loggingEnabled: true,
  classifiers: [],
  chatModels: [],
  accumulatedCost: 1.2,
  history: [{ actual: { ...actual, model: 'small', tier: 'low' } }, { actual }],
  privacy: { advisorEnabled: false, approvedModels: [], auth: 'unknown' },
};

const setup = (state = snapshot) => {
  let component: Component | undefined;
  const tui = { terminal: { columns: 80, rows: 37 }, requestRender: vi.fn() };
  const ui = {
    custom: vi.fn(
      (
        factory: Parameters<ExtensionContext['ui']['custom']>[0],
        _options: unknown,
      ) =>
        new Promise((resolve) => {
          const created = factory(
            tui as unknown as TUI,
            { fg: (_tone: string, line: string) => line } as never,
            { matches: (key: string) => key === '\u0003' } as never,
            resolve,
          );
          if (!('render' in created))
            throw new Error('Expected synchronous panel');
          component = created;
        }),
    ),
    select:
      vi.fn<
        (title: string, options: string[]) => Promise<string | undefined>
      >(),
    notify: vi.fn(),
  };
  const ctx = {
    ui,
    getContextUsage: () => ({
      tokens: 18_000,
      contextWindow: 128_000,
      percent: 14,
    }),
  } as unknown as ExtensionContext;
  const unsub = vi.fn();
  const controller = new AbortController();
  const adapters = {
    getSnapshot: () => state,
    subscribe: vi.fn(() => unsub),
    applyControls: vi
      .fn<RouterUIAdapters['applyControls']>()
      .mockResolvedValue('applied'),
    applyRoutes: vi.fn<RouterUIAdapters['applyRoutes']>(),
    runtimeActions: {
      setEffort: vi.fn(() => true),
      setEngine: vi.fn(),
      resetCache: vi.fn(),
      exportReplay: vi.fn(),
    },
    signal: controller.signal,
  } satisfies RouterUIAdapters;
  const profiles = {
    names: () => ['alt', 'demo'],
    select: vi.fn(async () => true),
  };
  const open = () => openRouterQuickPanel(ctx, adapters, profiles);
  const key = (key: string) => required(component).handleInput?.(key);
  const render = (width: number) => required(component).render(width);
  return {
    ui,
    ctx,
    unsub,
    controller,
    adapters,
    open,
    key,
    render,
    tui,
    profiles,
  };
};

describe('openRouterQuickPanel', () => {
  it('keeps the actual and next route separate and moves to a right overlay after resize', async () => {
    const s = setup({
      ...snapshot,
      pendingControls: { ...snapshot.controls, pin: 'high' },
    });
    const opened = s.open();
    const rendered = s.render(80);
    expect(rendered.join('\n')).toContain('Now  Large · medium');
    expect(rendered.join('\n')).toContain('Next  pin high');
    expect(rendered.join('\n')).toContain(
      'Context [█░░░░░░░░░] 14% · 18K/128K',
    );
    expect(rendered.join('\n')).toContain('Catalog $1.20 · 1 observed switch');
    expect(rendered.join('\n')).toContain('▂▄ → ▂▄▆█');
    s.tui.terminal.columns = 130;
    s.render(130);
    await vi.waitFor(() => expect(s.ui.custom).toHaveBeenCalledTimes(2));
    expect(s.ui.custom.mock.calls[1]?.[1]).toMatchObject({
      overlay: true,
      overlayOptions: { anchor: 'top-right' },
    });
    expect(s.render(62).every((line) => visibleWidth(line) <= 62)).toBe(true);
    s.key('u');
    await expect(opened).resolves.toBe('usage');
    expect(s.unsub).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['m', 'cost', { key: 'mode', before: 'quality', after: 'cost' }],
    ['i', 'high', { key: 'pin', before: 'auto', after: 'high' }],
  ] as const)(
    'queues a single CAS edit for %s, including a pending value',
    async (key, selected, change) => {
      const s = setup({
        ...snapshot,
        pendingControls: { ...snapshot.controls, mode: 'quality' },
      });
      s.ui.select.mockResolvedValue(selected);
      const opened = s.open();
      s.key(key);
      await opened;
      expect(s.ui.select.mock.calls[0]?.[1]?.[0]).toBe(
        key === 'm' ? 'quality (current)' : 'auto (current)',
      );
      if (key === 'i')
        expect(s.ui.select.mock.calls[0]?.[1]).toEqual([
          'auto (current)',
          'high',
        ]);
      expect(s.adapters.applyControls).toHaveBeenCalledExactlyOnceWith({
        profile: 'demo',
        action: 'apply',
        changes: [change],
      });
      expect(s.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('next user turn'),
        'info',
      );
    },
  );

  it('starts the mode picker on inherit when no override is set', async () => {
    const s = setup();
    s.ui.select.mockResolvedValue('inherit (current)');
    const opened = s.open();
    s.key('m');
    await opened;
    expect(s.ui.select.mock.calls[0]?.[1]?.[0]).toBe('inherit (current)');
    expect(s.adapters.applyControls).not.toHaveBeenCalled();
  });

  it('opens current-first profile selection and re-enables a saved profile from off', async () => {
    const s = setup({ ...snapshot, lifecycle: 'off' });
    s.ui.select.mockResolvedValue('demo (current)');
    const opened = s.open();
    expect(s.render(80).join('\n')).toContain('Router off');
    s.key('m');
    expect(s.ui.select).not.toHaveBeenCalled();
    s.key('P');
    await opened;
    expect(s.ui.select.mock.calls[0]?.[1]).toEqual(['demo (current)', 'alt']);
    expect(s.profiles.select).toHaveBeenCalledWith('demo');
  });

  it('returns from a cancelled selector, then closes and releases listeners on owner abort', async () => {
    const s = setup();
    s.ui.select.mockResolvedValue(undefined);
    const opened = s.open();
    s.key('m');
    await vi.waitFor(() => expect(s.ui.custom).toHaveBeenCalledTimes(2));
    s.controller.abort();
    await expect(opened).resolves.toBeUndefined();
    expect(s.unsub).toHaveBeenCalledTimes(2);
    expect(s.adapters.applyControls).not.toHaveBeenCalled();
  });

  it('does not overwrite a changed pin after the picker closes', async () => {
    const s = setup();
    s.ui.select.mockResolvedValue('high');
    s.adapters.applyControls.mockResolvedValue('conflict');
    const opened = s.open();
    s.key('i');
    await opened;
    expect(s.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining('unavailable'),
      'warning',
    );
  });

  it('uses the existing one-shot effort action', async () => {
    const s = setup();
    s.ui.select.mockResolvedValue('up');
    const opened = s.open();
    s.key('e');
    await opened;
    expect(s.adapters.runtimeActions.setEffort).toHaveBeenCalledWith('up');
    expect(s.adapters.applyControls).not.toHaveBeenCalled();
  });
});
