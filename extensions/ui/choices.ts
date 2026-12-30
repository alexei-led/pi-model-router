import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { ROUTER_PIN_VALUES } from '../domain';
import {
  ROUTER_MODES,
  type RouterUIAdapters,
  type RouterUIControlChange,
  type RouterUISnapshot,
} from '../types';

export type Control = 'mode' | 'pin' | 'effort';

const apply = async (
  ctx: ExtensionContext,
  adapters: RouterUIAdapters,
  s: RouterUISnapshot,
  change: RouterUIControlChange,
) => {
  if (adapters.signal?.aborted || change.before === change.after) return;
  const result = await adapters.applyControls({
    profile: s.profile,
    action: 'apply',
    changes: [change],
  });
  if (adapters.signal?.aborted) return;
  if (result !== 'applied') {
    ctx.ui.notify(
      'Router control changed or unavailable. Reopen /router.',
      'warning',
    );
    return;
  }
  ctx.ui.notify(
    s.controls[change.key] === change.after
      ? `Router ${change.key} queue cleared`
      : `Router ${change.key}: ${change.after ?? 'inherit'} · next user turn`,
    'info',
  );
};

// Both the mouse strip and keyboard picker operate on the same pending snapshot.
export const controlChoices = (
  ctx: ExtensionContext,
  adapters: RouterUIAdapters,
  s: RouterUISnapshot,
  control: Control,
) => {
  const current = s.pendingControls ?? s.controls;
  if (control === 'mode')
    return [undefined, ...ROUTER_MODES].map((value) => ({
      label: value ?? 'inherit',
      current: value === current.mode,
      select: () =>
        apply(ctx, adapters, s, {
          key: 'mode',
          before: current.mode,
          after: value,
        }),
    }));
  if (control === 'pin')
    return ROUTER_PIN_VALUES.filter(
      (value) => value === 'auto' || s.eligible[value],
    ).map((value) => ({
      label: value,
      current: value === current.pin,
      select: () =>
        apply(ctx, adapters, s, {
          key: 'pin',
          before: current.pin,
          after: value,
        }),
    }));
  return (['up', 'down', 'cancel'] as const).map((value) => ({
    label: value,
    current: value === s.runtime?.queuedEffort,
    select: () => {
      if (adapters.signal?.aborted) return;
      if (adapters.runtimeActions?.setEffort(value))
        ctx.ui.notify(
          value === 'cancel'
            ? 'One-shot effort cleared'
            : `Effort ${value} · next user turn`,
          'info',
        );
      else ctx.ui.notify('Next-turn effort unavailable.', 'warning');
    },
  }));
};
