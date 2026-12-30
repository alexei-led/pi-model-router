import type { Component, TuiMouseEvent } from '@earendil-works/pi-tui';
import { visibleWidth } from '@earendil-works/pi-tui';

export const pointer = (
  x: number,
  y: number,
  type: TuiMouseEvent['type'] = 'press',
): TuiMouseEvent => ({
  x,
  y,
  screenX: x,
  screenY: y,
  width: 100,
  height: 30,
  button: 'left',
  type,
  shift: false,
  ctrl: false,
  alt: false,
});

export const clickLabel = (
  component: Component,
  width: number,
  label: string,
) => {
  const lines = component.render(width);
  const y = lines.findIndex((line) => line.includes(label));
  const line = lines[y];
  if (!line || !component.handleMouse)
    throw new Error(`No clickable ${label}: ${lines.join('\n')}`);
  const x = visibleWidth(line.slice(0, line.indexOf(label)));
  if (!component.handleMouse(pointer(x, y))?.handled)
    throw new Error(`Missed ${label} at ${x},${y}`);
  // A loader or streaming agent can repaint between the press and release.
  component.render(width);
  component.handleMouse(pointer(x, y, 'release'));
  component.handleMouse(pointer(x, y, 'click'));
};
