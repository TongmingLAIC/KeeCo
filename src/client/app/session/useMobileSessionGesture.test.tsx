import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useMobileSessionGesture } from './useMobileSessionGesture';

const open = vi.fn();
const select = vi.fn();
const more = vi.fn();
function Row() {
  const [side, onReveal] = useState<'left' | 'right' | null>(null);
  const [disabled, setDisabled] = useState(false);
  const gesture = useMobileSessionGesture({
    side,
    onReveal,
    onSelect: () => {
      select();
      setDisabled(true);
    },
    disabled
  });
  return (
    <div {...gesture}>
      <button role="option" aria-selected={disabled} onClick={open}>
        会话
      </button>
      <button data-session-more onClick={more}>
        更多
      </button>
    </div>
  );
}
function pointer(
  type: string,
  x: number,
  y = 40,
  target: Element = screen.getByRole('option'),
  id = 1,
  button = 0
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button
  });
  Object.defineProperties(event, {
    pointerId: { value: id },
    pointerType: { value: 'touch' },
    isPrimary: { value: id === 1 }
  });
  return fireEvent(target, event);
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function expectReveal(row: HTMLElement, offset: number) {
  expect(row.style.marginLeft).toBe(`${Math.max(offset, 0)}px`);
  expect(row.style.marginRight).toBe(`${Math.max(-offset, 0)}px`);
}

it.each([
  [50, -128],
  [280, 64]
])('tracks a swipe to %i, suppresses its click and closes on reverse or a tap', (end, offset) => {
  render(<Row />);
  const button = screen.getByRole('option');
  const front = button.parentElement!;
  const swipe = () => {
    pointer('pointerdown', 200);
    fireEvent.blur(screen.getByText('更多'));
    expect(front.dataset.pressing).toBe('true');
    pointer('pointermove', 200 + Math.sign(offset) * 22);
    expect(front.dataset.dragging).toBe('true');
    expect(front.dataset.direction).toBe(offset < 0 ? 'left' : 'right');
    expectReveal(front, Math.sign(offset) * 22);
    pointer('pointermove', end);
    expectReveal(front, offset);
    pointer('pointerup', end);
    expect(front.dataset.dragging).toBeUndefined();
    expect(fireEvent.click(button)).toBe(false);
    expectReveal(front, offset);
  };
  swipe();
  pointer('pointerdown', 200);
  pointer('pointermove', 200 - offset * 2);
  pointer('pointerup', 200 - offset * 2);
  expectReveal(front, 0);
  swipe();
  pointer('pointerdown', 200);
  pointer('pointerup', 200);
  expect(fireEvent.click(button)).toBe(false);
  expectReveal(front, 0);
  expect(open).not.toHaveBeenCalled();
  pointer('pointerdown', 200);
  pointer('pointerup', 200);
  fireEvent.click(button);
  expect(open).toHaveBeenCalledOnce();
});

it('selects once on hold, swallowing the release click even after selection mode starts', () => {
  render(<Row />);
  const button = screen.getByRole('option');
  pointer('pointerdown', 100);
  pointer('pointermove', 103, 43);
  act(() => vi.advanceTimersByTime(550));
  expect(select).toHaveBeenCalledOnce();
  expect(fireEvent.contextMenu(button)).toBe(false);
  pointer('pointerup', 103);
  expect(fireEvent.click(button)).toBe(false);
  expect(open).not.toHaveBeenCalled();
  pointer('pointerdown', 100);
  pointer('pointermove', 190);
  act(() => vi.advanceTimersByTime(550));
  pointer('pointerup', 190);
  fireEvent.click(button);
  expect(open).toHaveBeenCalledOnce();
  expect(select).toHaveBeenCalledOnce();
});

it('does not activate another control moved under a held pointer on release', () => {
  render(<Row />);
  const target = screen.getByText('更多');
  pointer('pointerdown', 100);
  act(() => vi.advanceTimersByTime(500));
  pointer('pointerup', 100, 40, target);
  fireEvent.click(target, { detail: 1, pointerId: 1 });
  expect(more).not.toHaveBeenCalled();
  pointer('pointerdown', 100, 40, target);
  pointer('pointerup', 100, 40, target);
  fireEvent.click(target, { detail: 1, pointerId: 1 });
  expect(more).toHaveBeenCalledOnce();
});

it('leaves vertical scroll, edge gestures, more, right clicks and keyboard activation alone', () => {
  render(<Row />);
  const button = screen.getByRole('option');
  const menu = screen.getByText('更多');
  pointer('pointerdown', 100);
  expect(pointer('pointermove', 108, 90)).toBe(true);
  pointer('pointermove', 200, 120);
  pointer('pointerup', 200, 120);
  fireEvent.keyDown(button, { key: 'Enter' });
  fireEvent.click(button);
  expect(open).toHaveBeenCalledOnce();
  for (const x of [10, window.innerWidth - 10]) {
    pointer('pointerdown', x);
    pointer('pointermove', 140);
    pointer('pointerup', 140);
  }
  pointer('pointerdown', 100, 40, menu);
  act(() => vi.advanceTimersByTime(600));
  fireEvent.click(menu);
  expect(more).toHaveBeenCalledOnce();
  pointer('pointerdown', 100, 40, button, 1, 2);
  expect(fireEvent.contextMenu(button)).toBe(true);
  expectReveal(button.parentElement!, 0);
  expect(select).not.toHaveBeenCalled();
});

it('discards a cancelled drag, a second finger outside the row and an unmounted press', () => {
  const view = render(<Row />);
  const button = screen.getByRole('option');
  pointer('pointerdown', 100);
  pointer('pointermove', 160);
  pointer('pointercancel', 160);
  expectReveal(button.parentElement!, 0);
  pointer('pointerdown', 100);
  pointer('pointermove', 50);
  pointer('lostpointercapture', 50, 40, button);
  expect(button.parentElement!.dataset.dragging).toBe('true');
  pointer('lostpointercapture', 50, 40, button.parentElement!);
  expectReveal(button.parentElement!, 0);
  pointer('pointerdown', 100);
  pointer('pointerdown', 180, 40, document.body, 2);
  act(() => vi.advanceTimersByTime(550));
  expect(button.parentElement!.dataset.pressing).toBeUndefined();
  pointer('pointerdown', 100);
  view.unmount();
  act(() => vi.advanceTimersByTime(550));
  expect(select).not.toHaveBeenCalled();
});
