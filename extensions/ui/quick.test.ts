import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { type Component, type TUI, visibleWidth } from '@earendil-works/pi-tui';
import { describe, expect, it, vi } from 'vitest';
import { required } from '../test/fixtures';
import { clickLabel, pointer } from '../test/mouse';
import type {
  RouterUIAdapters,
  RouterUIRoute,
  RouterUISnapshot,
} from '../types';
import { updateRouterUIStrip } from '../ui';
import { panelOptions, panelPosition, routerVersion } from './layout';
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
  const theme = { fg: (_tone: string, line: string) => line };
  const ui = {
    theme,
    setWidget: vi.fn(),
    setStatus: vi.fn(),
    custom: vi.fn(
      (
        factory: Parameters<ExtensionContext['ui']['custom']>[0],
        _options: unknown,
      ) =>
        new Promise((resolve) => {
          const created = factory(
            tui as unknown as TUI,
            theme as never,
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
    mode: 'tui',
    getContextUsage: () => ({
      tokens: 18_000,
      contextWindow: 128_000,
      percent: 14,
    }),
  } as unknown as ExtensionContext;
  const unsub = vi.fn();
  const controller = new AbortController();
  const adapters = {
    layout: {
      get: () => ({ panel: 'side' as const, placement: 'below' as const }),
      set: vi.fn(),
    },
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
  const drawer = {};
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
    component: () => required(component),
    widget: (placement: 'above' | 'below' | 'hidden' | 'status' = 'below') => {
      Object.assign(tui, {
        mode: 'fullscreen',
        getFocusedComponent: () => ({ getText: () => '', setText: vi.fn() }),
      });
      const openQuick = vi.fn();
      updateRouterUIStrip(ctx, state, {
        placement,
        drawer,
        adapters,
        openQuick,
        widgetEnabled: true,
      });
      const factory = ui.setWidget.mock.calls.at(-1)?.[1];
      const dock: Component & { dispose?: () => void } = factory?.(tui, theme);
      return { dock, openQuick };
    },
  };
};

describe('openRouterQuickPanel', () => {
  it('keeps the actual and next route separate and moves to a right overlay after resize', async () => {
    const s = setup({
      ...snapshot,
      pendingControls: { ...snapshot.controls, pin: 'high' },
    });
    const opened = s.open();
    expect(s.render(45).join('\n')).toContain('Next  pin high');
    s.tui.terminal.columns = 130;
    s.render(130);
    await vi.waitFor(() => expect(s.ui.custom).toHaveBeenCalledTimes(2));
    const rendered = s.render(62);
    expect(rendered.join('\n')).toContain('Now  Large · medium');
    expect(rendered.join('\n')).toContain('Next  pin high');
    expect(rendered.join('\n')).toContain(
      'Context [█░░░░░░░░░] 14% · 18K/128K',
    );
    expect(rendered.join('\n')).toContain('Catalog $1.20 · 1 observed switch');
    expect(rendered.join('\n')).toContain('▂▄ → ▂▄▆█');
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

describe('responsive surface controls', () => {
  it.each(['above', 'below'] as const)(
    'opens one %s strip drawer without losing the actual route',
    async (placement) => {
      const s = setup({
        ...snapshot,
        profile: '工作',
        actual: { ...actual, model: '漢字-🚀' },
      });
      const { dock, openQuick } = s.widget(placement);
      expect(s.ui.setWidget.mock.calls.at(-1)?.[2]).toEqual({
        placement: `${placement}Editor`,
      });
      for (const width of [45, 60, 80, 100, 140]) {
        expect(dock.render(width)).toHaveLength(1);
        expect(visibleWidth(dock.render(width)[0] ?? '')).toBeLessThanOrEqual(
          width,
        );
      }
      clickLabel(dock, 45, 'Pin▾');
      const lines = dock.render(45);
      expect(lines).toHaveLength(2);
      expect(lines[placement === 'above' ? 0 : 1]).toContain('•auto  high');
      expect(lines.join('')).not.toContain('micro');
      clickLabel(dock, 45, ' high ');
      expect(s.adapters.applyControls).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: [{ key: 'pin', before: 'auto', after: 'high' }],
        }),
      );
      clickLabel(dock, 45, 'Next▾');
      clickLabel(dock, 45, ' up ');
      expect(s.adapters.runtimeActions.setEffort).toHaveBeenCalledWith('up');
      clickLabel(dock, 45, 'balanced▾');
      clickLabel(dock, 45, ' quality ');
      expect(s.adapters.applyControls).toHaveBeenCalledTimes(2);
      clickLabel(dock, 45, '漢字');
      expect(openQuick).toHaveBeenCalledOnce();
      dock.dispose?.();
      expect(dock.handleMouse?.(pointer(0, 0))).toBeUndefined();
    },
  );
  it('keeps the open menu across status refreshes, not when the toggle disappears', () => {
    const s = setup();
    const { dock } = s.widget('above');
    clickLabel(dock, 60, 'Pin▾');
    dock.dispose?.();
    const refreshed = s.widget('above').dock;
    expect(refreshed.render(60)[0]).toContain('•auto');
    expect(refreshed.render(12)).toHaveLength(1);
    expect(refreshed.render(60)).toHaveLength(1);
    clickLabel(refreshed, 60, 'Pin▾');
    Object.assign(s.tui, { mode: 'regular' });
    expect(refreshed.render(60)).toHaveLength(1);
    expect(refreshed.render(60)[0]).not.toContain('▾');
    expect(refreshed.handleMouse?.(pointer(1, 0))).toBeUndefined();
    Object.assign(s.tui, { mode: 'fullscreen' });
    expect(refreshed.render(60)[0]).toContain('Pin▾');
  });
  it('does not replace a native dialog or apply a stale chip after resize', () => {
    const s = setup();
    const { dock, openQuick } = s.widget();
    Object.assign(s.tui, {
      getFocusedComponent: () => ({ handleInput: vi.fn() }),
    });
    clickLabel(dock, 60, 'Large');
    expect(openQuick).not.toHaveBeenCalled();
    const x = required(dock.render(60)[0]).indexOf('Pin▾');
    dock.handleMouse?.(pointer(x, 0));
    dock.render(24);
    dock.handleMouse?.(pointer(x, 0, 'click'));
    expect(dock.render(60)).toHaveLength(1);
  });
  it('clears both surfaces when hidden; status leaves just the footer', () => {
    const s = setup();
    s.widget('hidden');
    expect(s.ui.setStatus).toHaveBeenLastCalledWith('router', undefined);
    expect(s.ui.setWidget).toHaveBeenLastCalledWith('router', undefined);
    s.widget('status');
    expect(s.ui.setStatus).toHaveBeenLastCalledWith(
      'router',
      expect.stringContaining('Large'),
    );
    expect(s.ui.setWidget).toHaveBeenLastCalledWith('router', undefined);
  });
  it('resolves all panel positions at the terminal breakpoint', () => {
    expect(panelPosition(undefined, 140)).toBe('inline');
    expect(panelPosition('side', 99)).toBe('inline');
    expect(panelPosition('bottom', 99)).toBe('inline');
    expect(panelPosition('bottom', 100)).toBe('bottom');
    expect(panelPosition('auto', 100, true)).toBe('bottom');
    expect(panelPosition('auto', 100)).toBe('side');
    expect(panelOptions('bottom', 62).anchor).toBe('bottom-center');
  });
  it('clicks through the compact quick panel and fullscreen picker, avoiding stale click targets', async () => {
    const s = setup();
    Object.assign(s.tui, { mode: 'fullscreen' });
    const opened = s.open();
    expect(s.render(45).join('')).toContain(routerVersion);
    expect(s.render(45).join('')).not.toContain('Catalog');
    expect(s.render(45).join('')).toContain('E Effort');
    const panel = s.component();
    expect(panel.handleMouse?.(pointer(0, 0))).toBeUndefined();
    clickLabel(panel, 45, 'M Mode');
    await vi.waitFor(() => expect(s.ui.custom).toHaveBeenCalledTimes(2));
    const picker = s.component();
    clickLabel(picker, 45, 'quality');
    await opened;
    expect(s.adapters.applyControls).toHaveBeenCalledOnce();
  });
  it('cancels the fullscreen picker with the mouse then uses the keyboard', async () => {
    const s = setup();
    Object.assign(s.tui, { mode: 'fullscreen' });
    const opened = s.open();
    s.key('p');
    await vi.waitFor(() => expect(s.ui.custom).toHaveBeenCalledTimes(2));
    clickLabel(s.component(), 45, '×');
    await vi.waitFor(() => expect(s.ui.custom).toHaveBeenCalledTimes(3));
    s.key('p');
    await vi.waitFor(() => expect(s.ui.custom).toHaveBeenCalledTimes(4));
    s.key('\x1b[B');
    s.key('\r');
    await opened;
    expect(s.profiles.select).toHaveBeenCalledWith('alt');
  });
});
