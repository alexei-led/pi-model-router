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
// Handle presses to avoid starting a text selection. Pi may redraw between
// press and click; use the current callback only for the same rendered label.
export class MouseTargets {
  private cells: {
    row: number;
    left: number;
    right: number;
    text: string;
    run: () => void;
  }[] = [];
  private pressed: { row: number; left: number; text: string } | undefined;
  beginFrame = () => {
    this.cells = [];
  };
  clear = () => {
    this.cells = [];
    this.pressed = undefined;
  };
  add = (row: number, left: number, text: string, run: () => void) => {
    this.cells.push({ row, left, text, right: left + visibleWidth(text), run });
  };
  handle = (event: TuiMouseEvent) => {
    if (event.button !== 'left') return;
    const target = this.cells.find(
      (c) => c.row === event.y && c.left <= event.x && event.x < c.right,
    );
    if (event.type === 'press') {
      this.pressed = target;
      return target ? { handled: true, render: false } : undefined;
    }
    if (event.type !== 'click') return;
    const pressed = this.pressed;
    this.pressed = undefined;
    if (
      !pressed ||
      !target ||
      pressed.row !== target.row ||
      pressed.left !== target.left ||
      pressed.text !== target.text
    )
      return;
    target.run();
    return { handled: true };
  };
}
