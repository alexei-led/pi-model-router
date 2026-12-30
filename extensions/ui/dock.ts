import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import {
  type TUI,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import type { RouterUIAdapters, RouterUISnapshot } from '../types';
import { type Control, controlChoices } from './choices';
import { MouseTargets } from './layout';

export const routerDock = (
  ctx: ExtensionContext,
  tui: TUI,
  theme: Theme,
  s: RouterUISnapshot,
  adapters: RouterUIAdapters,
  open: () => void,
  above: boolean,
  renderCore: (width: number) => string,
) => {
  const targets = new MouseTargets();
  let active: Control | undefined;
  let disposed = false;
  const select = (control: Control) => {
    active = active === control ? undefined : control;
    tui.requestRender();
  };
  const label = (control: Control, text: string) =>
    ` ${text}${active === control ? '▴' : '▾'} `;
  const chips: [Control, string][] = [
    ['mode', s.mode.mode],
    ['pin', s.controls.pin === 'auto' ? 'Pin' : `pin ${s.controls.pin}`],
    [
      'effort',
      s.runtime?.queuedEffort ? `next ${s.runtime.queuedEffort}` : 'Next',
    ],
  ];
  const strip = (width: number, row: number) => {
    // Only add complete buttons when the actual route and alert markers fit.
    const core = renderCore(width);
    let used = visibleWidth(core);
    let text = core;
    targets.add(row, 0, core, open);
    for (const [control, name] of chips) {
      const chip = label(control, name);
      if (used + visibleWidth(chip) > width) continue;
      targets.add(row, used, chip, () => select(control));
      text += theme.fg(control === active ? 'accent' : 'muted', chip);
      used += visibleWidth(chip);
    }
    return text;
  };
  const choices = (control: Control, width: number, row: number) => {
    let line = '';
    for (const item of controlChoices(ctx, adapters, s, control)) {
      const text = `${item.current ? '•' : ' '}${item.label} `;
      const left = visibleWidth(line);
      if (left + visibleWidth(text) > width) break;
      targets.add(row, left, text, () => {
        active = undefined;
        tui.requestRender();
        void item.select();
      });
      line += theme.fg(item.current ? 'accent' : 'text', text);
    }
    return truncateToWidth(line, width);
  };
  return {
    dispose: () => {
      disposed = true;
      targets.clear();
    },
    invalidate: targets.clear,
    handleMouse: (event: Parameters<typeof targets.handle>[0]) =>
      disposed || adapters.signal?.aborted ? undefined : targets.handle(event),
    render: (width: number) => {
      targets.clear();
      const main = strip(width, active && above ? 1 : 0);
      if (!active) return [main];
      const submenu = choices(active, width, above ? 0 : 1);
      return above ? [submenu, main] : [main, submenu];
    },
  };
};
