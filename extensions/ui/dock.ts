import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import {
  type TUI,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import type {
  StripControl as Control,
  RouterUIAdapters,
  RouterUISnapshot,
} from '../types';
import { controlChoices } from './choices';
import { MouseTargets } from './layout';

// Built-in dialogs (e.g. /login) aren't on Pi's extension dialog stack.
// Only replace an editor. If the host cannot expose focus, keep /router.
const editorFocused = (tui: TUI & { getFocusedComponent?: () => unknown }) => {
  const focus = tui.getFocusedComponent?.();
  return (
    focus !== null &&
    typeof focus === 'object' &&
    'getText' in focus &&
    typeof focus.getText === 'function' &&
    'setText' in focus &&
    typeof focus.setText === 'function'
  );
};

export const routerDock = (
  ctx: ExtensionContext,
  tui: TUI,
  theme: Theme,
  s: RouterUISnapshot,
  adapters: RouterUIAdapters,
  open: () => void,
  above: boolean,
  renderCore: (width: number) => string,
  renderPlain: (width: number) => string[],
  drawer: { active?: Control | undefined } = {},
) => {
  const targets = new MouseTargets();

  let disposed = false;
  const select = (control: Control) => {
    drawer.active = drawer.active === control ? undefined : control;
    tui.requestRender();
  };
  const label = (control: Control, text: string) =>
    ` ${text}${drawer.active === control ? '▴' : '▾'} `;
  const chips: [Control, string][] = [
    ['mode', s.mode.mode],
    ['pin', s.controls.pin === 'auto' ? 'Pin' : `pin ${s.controls.pin}`],
    [
      'effort',
      s.runtime?.queuedEffort ? `next ${s.runtime.queuedEffort}` : 'Next',
    ],
  ];
  const strip = (width: number) => {
    // Only add complete buttons when the actual route and alert markers fit.
    const core = renderCore(width);
    let used = visibleWidth(core);
    let text = core;
    const buttons = [];
    for (const [control, name] of chips) {
      const chip = label(control, name);
      if (used + visibleWidth(chip) > width) continue;
      buttons.push({ control, chip, left: used });
      used += visibleWidth(chip);
    }
    if (!buttons.some((b) => b.control === drawer.active))
      drawer.active = undefined;
    const row = drawer.active && above ? 1 : 0;
    targets.add(row, 0, core, () => {
      if (editorFocused(tui)) open();
    });
    for (const { control, chip, left } of buttons) {
      targets.add(row, left, chip, () => select(control));
      text += theme.fg(control === drawer.active ? 'accent' : 'muted', chip);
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
        drawer.active = undefined;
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
      disposed || adapters.signal?.aborted || tui.mode !== 'fullscreen'
        ? undefined
        : targets.handle(event),
    render: (width: number) => {
      if (tui.mode !== 'fullscreen') {
        drawer.active = undefined;
        targets.clear();
        return renderPlain(width);
      }
      targets.beginFrame();
      const main = strip(width);
      if (!drawer.active) return [main];
      const submenu = choices(drawer.active, width, above ? 0 : 1);
      return above ? [submenu, main] : [main, submenu];
    },
  };
};
