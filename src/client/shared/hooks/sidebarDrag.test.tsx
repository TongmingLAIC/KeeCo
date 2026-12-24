import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useSidebarDragSource } from './sidebarDrag';
function Source() {
  const drag = useSidebarDragSource({ kind: 'session', id: 'session', identity: 'personal:owner' });
  return (
    <div onPointerDown={drag.onPointerDown}>
      <a href="/session/session">会话</a>
    </div>
  );
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function gesture() {
  render(
    <>
      <Source />
      <div data-project-drop-id="target">目标项目</div>
    </>
  );
  const target = screen.getByText('目标项目');
  const drop = vi.fn();
  target.addEventListener('keeco-sidebar-drop', drop);
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: vi.fn(() => target)
  });
  const pointer = (type: string, x: number) => {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: 20,
      button: 0
    });
    Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: 'mouse' } });
    fireEvent(type === 'pointerdown' ? screen.getByRole('link') : window, event);
  };
  return { pointer, drop };
}
it('commits an internal pointer drag and suppresses the release click without navigating', () => {
  const { pointer, drop } = gesture();
  pointer('pointerdown', 0);
  pointer('pointermove', 30);
  pointer('pointerup', 30);
  expect(drop).toHaveBeenCalledOnce();
  expect(drop.mock.calls[0]![0].detail).toMatchObject({
    kind: 'session',
    id: 'session',
    identity: 'personal:owner'
  });
  expect(fireEvent.click(screen.getByRole('link'))).toBe(false);
});
it('treats small movements as clicks and Escape as a cancelled drag', () => {
  const { pointer, drop } = gesture();
  pointer('pointerdown', 0);
  pointer('pointermove', 2);
  pointer('pointerup', 2);
  expect(drop).not.toHaveBeenCalled();
  pointer('pointerdown', 0);
  pointer('pointermove', 30);
  fireEvent.keyDown(window, { key: 'Escape' });
  pointer('pointerup', 30);
  expect(drop).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link'));
});
