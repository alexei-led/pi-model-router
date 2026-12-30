import type { OverlayOptions, TuiMouseEvent } from '@earendil-works/pi-tui';
import { visibleWidth } from '@earendil-works/pi-tui';
import manifest from '../../package.json' with { type: 'json' };
import type { PanelLayout } from '../types';

export const routerVersion = `v${manifest.version}`;
export const WIDE_COLUMNS = 100;
export type Position = Exclude<PanelLayout, 'auto'>;

export const panelPosition = (
  layout: PanelLayout = 'inline',
  columns: number,
  quick = false,
): Position => {
  if (columns < WIDE_COLUMNS) return 'inline';
  return layout === 'auto' ? (quick ? 'bottom' : 'side') : layout;
};

export const panelOptions = (
  position: Position,
  width: number,
): OverlayOptions => ({
  anchor: position === 'bottom' ? 'bottom-center' : 'top-right',
  width,
  maxHeight: '100%',
  margin: position === 'bottom' ? { bottom: 6 } : 1,
});

// Hit-test the rendered cells, never JS string offsets or screen coordinates.
// Only a handled press can produce a Pi click. Never take focus from the editor.
export class MouseTargets {
  private cells: {
    row: number;
    left: number;
    right: number;
    run: () => void;
  }[] = [];
  private pressed: (() => void) | undefined;
  clear = () => {
    this.cells = [];
    this.pressed = undefined;
  };
  add = (row: number, left: number, text: string, run: () => void) => {
    this.cells.push({ row, left, right: left + visibleWidth(text), run });
  };
  handle = (event: TuiMouseEvent) => {
    if (event.button !== 'left') return;
    const target = this.cells.find(
      (c) => c.row === event.y && c.left <= event.x && event.x < c.right,
    );
    if (!target) return;
    if (event.type === 'press') {
      this.pressed = target.run;
      return { handled: true, render: false };
    }
    if (event.type === 'click' && this.pressed === target.run) {
      this.pressed = undefined;
      target.run();
      return { handled: true };
    }
    return;
  };
}
