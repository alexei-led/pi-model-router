import type {
  ContextUsage,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import { ROUTER_PIN_VALUES } from '../domain';
import type {
  RouterUIAdapters,
  RouterUIControlChange,
  RouterUISnapshot,
  RouterUIView,
} from '../types';
import { ROUTER_MODES } from '../types';
import { compactCount, count, percent, tierMeter, usd } from './format';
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
const WIDE_COLUMNS = 100;

const contextLine = (usage: ContextUsage | undefined) => {
  const { tokens, contextWindow } = usage ?? {};
  if (tokens == null || !contextWindow) return 'Context unknown';
  const share = tokens / contextWindow;
  return `Context ${textBar(share)} ${percent(share)} · ${compactCount(tokens)}/${compactCount(contextWindow)}`;
};

const summary = (s: RouterUISnapshot, usage: ContextUsage | undefined) => {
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
    `Router · ${s.profile}`,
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

const renderPanel = (
  s: RouterUISnapshot,
  usage: ContextUsage | undefined,
  width: number,
  rows: number,
  wide: boolean,
) => {
  const footer =
    s.lifecycle === 'off'
      ? ['P Profile  ·  U Usage  ·  D Details  ·  Esc close']
      : [
          'P Profile  ·  M Mode  ·  I Pin  ·  E Effort',
          'U Usage    ·  D Details  ·  Esc close',
        ];
  const framed = width >= 8 && rows >= 13;
  const inner = Math.max(1, width - (framed ? 4 : 0));
  const height = Math.max(
    footer.length,
    rows - (wide ? 2 : 9) - (framed ? 2 : 0),
  );
  const content = [
    ...summary(s, usage).slice(0, height - footer.length),
    ...footer,
  ].map((line) => truncateToWidth(line, inner));
  if (!framed) return content;
  return [
    `╭${'─'.repeat(width - 2)}╮`,
    ...content.map(
      (line) =>
        `│ ${line}${' '.repeat(Math.max(0, inner - visibleWidth(line)))} │`,
    ),
    `╰${'─'.repeat(width - 2)}╯`,
  ];
};

interface QuickProfiles {
  names: () => string[];
  select: (profile: string) => Promise<boolean>;
}

const readAction = (
  ctx: ExtensionContext,
  adapters: RouterUIAdapters,
  dimensions: { columns: number },
) => {
  const wide = dimensions.columns >= WIDE_COLUMNS;
  const usage = ctx.getContextUsage?.();
  return ctx.ui.custom<Exit>(
    (tui, theme, bindings, done) => {
      let active = true;
      let snapshot = adapters.getSnapshot();
      const unsubscribe = adapters.subscribe(() => {
        snapshot = adapters.getSnapshot();
        tui.requestRender();
      });
      const dispose = () => {
        if (!active) return;
        active = false;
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
        invalidate: () => {},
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
          if (dimensions.columns >= WIDE_COLUMNS !== wide)
            queueMicrotask(() => finish('resize'));
          return renderPanel(
            snapshot,
            usage,
            width,
            tui.terminal.rows,
            wide,
          ).map((line) => theme.fg('text', line));
        },
      };
    },
    {
      overlay: wide,
      overlayOptions: { anchor: 'top-right', width: 62, margin: 1 },
    },
  );
};

const choose = async <T extends string | undefined>(
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  title: string,
  current: T | undefined,
  values: readonly T[],
) => {
  const ordered = [
    ...values.filter((value) => value === current),
    ...values.filter((value) => value !== current),
  ];
  const options = ordered.map((value) => ({
    value,
    label: `${value ?? 'inherit'}${value === current ? ' (current)' : ''}`,
  }));
  if (!options.length) return;
  const selection = await ctx.ui.select(
    title,
    options.map(({ label }) => label),
    signal ? { signal } : undefined,
  );
  return signal?.aborted
    ? undefined
    : options.find(({ label }) => label === selection);
};

const changeControl = async (
  ctx: ExtensionContext,
  adapters: RouterUIAdapters,
  snapshot: RouterUISnapshot,
  action: 'm' | 'i',
): Promise<boolean> => {
  const current = snapshot.pendingControls ?? snapshot.controls;
  let change: RouterUIControlChange;
  if (action === 'm') {
    const picked = await choose(
      ctx,
      adapters.signal,
      'Router mode',
      current.mode,
      [undefined, ...ROUTER_MODES],
    );
    if (!picked) return false;
    change = { key: 'mode', before: current.mode, after: picked.value };
  } else {
    const picked = await choose(
      ctx,
      adapters.signal,
      'Router pin',
      current.pin,
      ROUTER_PIN_VALUES.filter(
        (tier) => tier === 'auto' || snapshot.eligible[tier],
      ),
    );
    if (!picked) return false;
    change = { key: 'pin', before: current.pin, after: picked.value };
  }
  if (change.before === change.after) return true;
  const result = await adapters.applyControls({
    profile: snapshot.profile,
    action: 'apply',
    changes: [change],
  });
  if (adapters.signal?.aborted) return true;
  if (result !== 'applied') {
    ctx.ui.notify(
      'Router control changed or unavailable. Reopen /router.',
      'warning',
    );
    return true;
  }
  ctx.ui.notify(
    snapshot.controls[change.key] === change.after
      ? `Router ${change.key} queue cleared`
      : `Router ${change.key}: ${change.after ?? 'inherit'} · next user turn`,
    'info',
  );
  return true;
};

/** The quick path changes at most one control; detailed editors stay command-addressable. */
export const openRouterQuickPanel = async (
  ctx: ExtensionContext,
  adapters: RouterUIAdapters,
  profiles: QuickProfiles,
): Promise<RouterUIView | undefined> => {
  const dimensions = { columns: process.stdout.columns ?? 80 };
  while (!adapters.signal?.aborted) {
    const action = await readAction(ctx, adapters, dimensions);
    if (adapters.signal?.aborted || action === 'close') return;
    if (action === 'u') return 'usage';
    if (action === 'd') return 'now';
    if (action === 'resize') continue;
    const snapshot = adapters.getSnapshot();
    if (action === 'p') {
      const picked = await choose(
        ctx,
        adapters.signal,
        'Router profile',
        snapshot.profile,
        profiles.names(),
      );
      if (!picked) continue;
      if (await profiles.select(picked.value))
        ctx.ui.notify(`Router profile: ${picked.value}`, 'info');
      return;
    }
    if (action === 'e') {
      const effort = await choose(
        ctx,
        adapters.signal,
        'Next-turn effort',
        snapshot.runtime?.queuedEffort,
        ['up', 'down', 'cancel'] as const,
      );
      if (!effort) continue;
      if (adapters.runtimeActions?.setEffort(effort.value))
        ctx.ui.notify(
          effort.value === 'cancel'
            ? 'One-shot effort cleared'
            : `Effort ${effort.value} · next user turn`,
          'info',
        );
      else ctx.ui.notify('Next-turn effort unavailable.', 'warning');
      return;
    }
    if (await changeControl(ctx, adapters, snapshot, action)) return;
  }
  return undefined;
};
