import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCompanionHitRegions } from './useCompanionHitRegions';

const host = vi.hoisted(() => ({ setCompanionHitRegions: vi.fn(async () => {}) }));
vi.mock('@keeco/shared/host/hostBridge', () => ({ readHostBridge: () => host }));
function Widget({ expanded = false }: { expanded?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  useCompanionHitRegions(root);
  return (
    <div ref={root}>
      <button data-companion-hit-region>Character</button>
      <aside data-companion-hit-region hidden={!expanded}>
        Status
      </aside>
    </div>
  );
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  host.setCompanionHitRegions.mockClear();
});
it('reports only visible surfaces and updates after hiding, resize, and unmount', async () => {
  let characterWidth = 132;
  let resized = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect = disconnect;
    }
  );
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
    this: HTMLElement
  ) {
    return (this.hidden ? [] : [this.getBoundingClientRect()]) as unknown as DOMRectList;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    return {
      x: this.tagName === 'BUTTON' ? 200 : 6,
      y: 12,
      width: this.tagName === 'BUTTON' ? characterWidth : 186,
      height: 80
    } as DOMRect;
  });
  const { rerender, unmount } = render(<Widget />);
  expect(host.setCompanionHitRegions).toHaveBeenLastCalledWith([
    { x: 200, y: 12, width: 132, height: 80 }
  ]);
  rerender(<Widget expanded />);
  // Hidden-attribute changes are observed by MutationObserver and delivered
  // asynchronously, like in the browser.
  await waitFor(() =>
    expect(host.setCompanionHitRegions).toHaveBeenLastCalledWith([
      { x: 200, y: 12, width: 132, height: 80 },
      { x: 6, y: 12, width: 186, height: 80 }
    ])
  );
  rerender(<Widget />);
  await waitFor(() =>
    expect(host.setCompanionHitRegions).toHaveBeenLastCalledWith([
      { x: 200, y: 12, width: 132, height: 80 }
    ])
  );
  host.setCompanionHitRegions.mockClear();
  fireEvent.resize(window);
  expect(host.setCompanionHitRegions).not.toHaveBeenCalled();
  characterWidth = 100;
  act(() => resized());
  await waitFor(() =>
    expect(host.setCompanionHitRegions).toHaveBeenLastCalledWith([
      { x: 200, y: 12, width: 100, height: 80 }
    ])
  );
  unmount();
  expect(host.setCompanionHitRegions).toHaveBeenLastCalledWith([]);
  expect(disconnect).toHaveBeenCalled();
});
