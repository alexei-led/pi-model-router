import type {
  ContextUsage,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
  SelectList,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import type {
  RouterUIAdapters,
  RouterUISnapshot,
  RouterUIView,
} from '../types';
import { controlChoices } from './choices';
import { compactCount, count, percent, tierMeter, usd } from './format';
import {
  MouseTargets,
  panelOptions,
  panelPosition,
  routerVersion,
  WIDE_COLUMNS,
} from './layout';
import {
  observedRouteChanges,
  pendingSummary,
  routeLabel,
  shortReason,
  textBar,
} from './presentation';

type Action = 'p' | 'm' | 'i' | 'e' | 'u' | 'd';
type Exit = Action | 'close' | 'resize';
const keys: readonly Action[] = ['p', 'm', 'i', 'e', 'u', 'd'];

const contextLine = (usage: ContextUsage | undefined) => {
  const { tokens, contextWindow } = usage ?? {};
  if (tokens == null || !contextWindow) return 'Context unknown';
  const share = tokens / contextWindow;
  return `Context ${textBar(share)} ${percent(share)} · ${compactCount(tokens)}/${compactCount(contextWindow)}`;
};

const summary = (
  s: RouterUISnapshot,
  usage: ContextUsage | undefined,
  compact: boolean,
) => {
  const title = `Router · ${s.profile}  ${routerVersion}`;
  const pending = pendingSummary(s);
  if (compact)
    return [
      title,
      s.lifecycle === 'off'
        ? 'Router off'
        : s.actual
          ? `${routeLabel(s.actual)} · ${shortReason(s)}`
          : 'No routed reply yet',
      ...(pending ? [`Next  ${pending}`] : []),
      ...(s.lifecycle === 'off'
        ? []
        : [`${s.mode.mode} · pin ${s.controls.pin}`]),
    ];
  const changes = observedRouteChanges(s.history);
  const switches = changes.filter(({ kind }) => kind === 'model');
  const recent = switches.slice(-4);
  const chart = [
    ...recent
      .slice(0, 1)
      .flatMap(({ from }) => (from ? [tierMeter(from.tier)] : [])),
    ...recent.map(({ to }) => tierMeter(to.tier)),
  ].join(' → ');
  const current =
    s.actual && s.lifecycle !== 'off'
      ? `Now  ${routeLabel(s.actual)}  ·  ${shortReason(s)}`
      : s.lifecycle === 'off'
        ? 'Router off · choose a profile'
        : 'Now  no routed reply yet';
  return [
    title,
    current,
    `${s.mode.mode} · ${s.controls.pin === 'auto' ? 'auto pin' : `pin ${s.controls.pin}`}`,
    `Next  ${pendingSummary(s) || 'no change queued'}`,
    '',
    contextLine(usage),
    `Catalog ${usd(s.accumulatedCost)} · ${changes.length ? count(switches.length, 'observed switch', 'observed switches') : 'no observed routes'}`,
    ...(chart ? [chart] : []),
    '',
  ];
};

const commands = {
  p: 'P Profile',
  m: 'M Mode',
  i: 'I Pin',
  e: 'E Effort',
  u: 'U Usage',
  d: 'D Details',
  close: 'Esc close',
} as const;
type Dimensions = { columns: number; mouse: boolean };
const renderPanel = (
  s: RouterUISnapshot,
  usage: ContextUsage | undefined,
  width: number,
  rows: number,
  compact: boolean,
  targets: MouseTargets,
  finish: (action: Exit) => void,
) => {
  targets.beginFrame();
  const available =
    s.lifecycle === 'off'
      ? (['p', 'u', 'd', 'close'] as const)
      : [...keys, 'close' as const];
  const footer: string[] = [];
  const buttons: {
    key: keyof typeof commands;
    row: number;
    left: number;
    text: string;
  }[] = [];
  let line = '';
  for (const key of available) {
    const text =
      width < 28
        ? key === 'close'
          ? 'Esc'
          : key.toUpperCase()
        : commands[key];
    if (line && visibleWidth(line) + 2 + visibleWidth(text) > width) {
      footer.push(line);
      line = '';
    }
    if (line) line += '  ';
    buttons.push({ key, row: footer.length, left: visibleWidth(line), text });
    line += text;
  }
  footer.push(line);
  const header = summary(s, usage, compact).slice(
    0,
    Math.max(0, rows - footer.length),
  );
  for (const button of buttons)
    targets.add(header.length + button.row, button.left, button.text, () =>
      finish(button.key),
    );
  return [...header, ...footer].map((text) => truncateToWidth(text, width));
};

interface QuickProfiles {
  names: () => string[];
  select: (profile: string) => Promise<boolean>;
}

const readAction = (
  ctx: ExtensionContext,
  adapters: RouterUIAdapters,
  dimensions: Dimensions,
) => {
  const position = () =>
    panelPosition(adapters.layout?.get().panel, dimensions.columns, true);
  const initial = position();
  const targets = new MouseTargets();
  const usage = ctx.getContextUsage?.();
  return ctx.ui.custom<Exit>(
    (tui, theme, bindings, done) => {
      dimensions.mouse = tui.mode === 'fullscreen';
      let active = true;
      let snapshot = adapters.getSnapshot();
      const unsubscribe = adapters.subscribe(() => {
        snapshot = adapters.getSnapshot();
        tui.requestRender();
      });
      const dispose = () => {
        if (!active) return;
        active = false;
        targets.clear();
        unsubscribe();
        adapters.signal?.removeEventListener('abort', abort);
      };
      const finish = (action: Exit) => {
        if (!active) return;
        dispose();
        done(action);
      };
      const abort = () => finish('close');
      adapters.signal?.addEventListener('abort', abort, { once: true });
      if (adapters.signal?.aborted) queueMicrotask(abort);
      return {
        dispose,
        invalidate: targets.clear,
        handleMouse: targets.handle,
        handleInput: (input) => {
          if (
            matchesKey(input, 'escape') ||
            bindings.matches(input, 'app.interrupt')
          ) {
            finish('close');
            return;
          }
          const key = keys.find((key) => key === input.toLowerCase());
          if (
            key &&
            (snapshot.lifecycle !== 'off' ||
              key === 'p' ||
              key === 'd' ||
              key === 'u')
          )
            finish(key);
        },
        render: (width) => {
          dimensions.columns = tui.terminal.columns;
          if (position() !== initial) queueMicrotask(() => finish('resize'));
          return renderPanel(
            snapshot,
            usage,
            width,
            tui.terminal.rows - (initial === 'side' ? 2 : 9),
            dimensions.columns < WIDE_COLUMNS,
            targets,
            finish,
          ).map((line) => theme.fg('text', line));
        },
      };
    },
    {
      overlay: initial !== 'inline',
      overlayOptions: panelOptions(initial, 62),
    },
  );
};

// Pi's ui.select does not forward mouse events. Fullscreen uses its TUI list directly.
const pick = async (
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  mouse: boolean,
  title: string,
  labels: string[],
) => {
  if (!labels.length || signal?.aborted) return;
  if (!mouse)
    return ctx.ui.select(title, labels, signal ? { signal } : undefined);
  return ctx.ui.custom<string | undefined>((tui, theme, bindings, done) => {
    const list = new SelectList(
      labels.map((value) => ({ value, label: value })),
      Math.max(1, Math.min(8, tui.terminal.rows - 11)),
      {
        selectedPrefix: (text) => theme.fg('accent', text),
        selectedText: (text) => theme.fg('accent', text),
        description: (text) => theme.fg('muted', text),
        scrollInfo: (text) => theme.fg('dim', text),
        noMatch: (text) => theme.fg('warning', text),
      },
    );
    const close = () => done(undefined);
    list.onSelect = (item) => done(item.value);
    list.onCancel = close;
    signal?.addEventListener('abort', close, { once: true });
    return {
      capturesViewportInput: true,
      invalidate: () => list.invalidate(),
      dispose: () => signal?.removeEventListener('abort', close),
      handleInput: (input) => {
        if (bindings.matches(input, 'app.interrupt')) close();
        else list.handleInput(input);
        tui.requestRender();
      },
      handleMouse: (event) => {
        if (event.y === 0) {
          if (event.button !== 'left') return;
          if (event.type === 'click') close();
          return { handled: true };
        }
        return list.handleMouse({
          ...event,
          y: event.y - 1,
          height: event.height - 1,
        });
      },
      render: (width) => [
        theme.fg('accent', truncateToWidth(`×  ${title}`, width)),
        ...list.render(width),
      ],
    };
  });
};

/** The quick path changes at most one control; detailed editors stay command-addressable. */
export const openRouterQuickPanel = async (
  ctx: ExtensionContext,
  adapters: RouterUIAdapters,
  profiles: QuickProfiles,
): Promise<RouterUIView | undefined> => {
  const dimensions = { columns: process.stdout.columns ?? 80, mouse: false };
  while (!adapters.signal?.aborted) {
    const action = await readAction(ctx, adapters, dimensions);
    if (adapters.signal?.aborted || action === 'close') return;
    if (action === 'u') return 'usage';
    if (action === 'd') return 'now';
    if (action === 'resize') continue;
    const snapshot = adapters.getSnapshot();
    if (action === 'p') {
      const names = profiles
        .names()
        .sort(
          (a, b) =>
            Number(b === snapshot.profile) - Number(a === snapshot.profile),
        );
      const labels = names.map((name) =>
        name === snapshot.profile ? `${name} (current)` : name,
      );
      const picked = await pick(
        ctx,
        adapters.signal,
        dimensions.mouse,
        'Router profile',
        labels,
      );
      if (adapters.signal?.aborted) return;
      const profile = picked ? names[labels.indexOf(picked)] : undefined;
      if (!profile) continue;
      if (await profiles.select(profile))
        ctx.ui.notify(`Router profile: ${profile}`, 'info');
      return;
    }
    const field = { m: 'mode', i: 'pin', e: 'effort' } as const;
    const choices = controlChoices(ctx, adapters, snapshot, field[action]).sort(
      (a, b) => Number(b.current) - Number(a.current),
    );
    const labels = choices.map((option) =>
      option.current ? `${option.label} (current)` : option.label,
    );
    const picked = await pick(
      ctx,
      adapters.signal,
      dimensions.mouse,
      action === 'e' ? 'Next-turn effort' : `Router ${field[action]}`,
      labels,
    );
    const choice = picked ? choices[labels.indexOf(picked)] : undefined;
    if (!choice) continue;
    await choice.select();
    return;
  }
  return;
};
