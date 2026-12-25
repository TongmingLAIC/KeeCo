import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useManagementTabScroll } from './useManagementTabScroll';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('restores a delayed page and lets the user take over before loading finishes', () => {
  let resized = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  let maxScroll = 400;
  function Page({ tab }: { tab: string }) {
    const { scroller } = useManagementTabScroll(tab, '/' + tab);
    const top = useRef(0);
    return (
      <main
        key={tab}
        ref={(node) => {
          scroller.current = node;
          if (node) {
            top.current = 0;
            Object.defineProperty(node, 'scrollTop', {
              configurable: true,
              get: () => top.current,
              set: (y: number) => {
                top.current = Math.min(maxScroll, y);
              }
            });
          }
        }}
      >
        <div />
      </main>
    );
  }
  const view = render(<Page tab="list" />);
  screen.getByRole('main').scrollTop = 230;
  fireEvent.scroll(screen.getByRole('main'));
  view.rerender(<Page tab="settings" />);
  maxScroll = 0;
  view.rerender(<Page tab="list" />);
  expect(screen.getByRole('main').scrollTop).toBe(0);
  maxScroll = 400;
  act(resized);
  expect(screen.getByRole('main').scrollTop).toBe(230);

  view.rerender(<Page tab="settings" />);
  maxScroll = 0;
  view.rerender(<Page tab="list" />);
  fireEvent.wheel(screen.getByRole('main'));
  maxScroll = 400;
  screen.getByRole('main').scrollTop = 70;
  fireEvent.scroll(screen.getByRole('main'));
  act(resized);
  expect(screen.getByRole('main').scrollTop).toBe(70);
});
