import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ActionSurface, SvgActionGroup } from './ActionSurface';

afterEach(cleanup);

it('opens a graph selection by pointer or keyboard, respecting handled shortcuts', () => {
  const onActivate = vi.fn();
  render(
    <svg>
      <SvgActionGroup
        aria-label="依赖关系"
        onActivate={onActivate}
        onKeyDown={(event) => {
          if (event.ctrlKey) event.preventDefault();
        }}
      >
        <path />
      </SvgActionGroup>
    </svg>
  );
  const edge = screen.getByRole('button', { name: '依赖关系' });
  expect(edge.tabIndex).toBe(0);
  fireEvent.click(edge.querySelector('path')!);
  fireEvent.keyDown(edge, { key: 'Enter' });
  fireEvent.keyDown(edge, { key: ' ' });
  fireEvent.keyDown(edge, { key: 'Enter', ctrlKey: true });
  expect(onActivate).toHaveBeenCalledTimes(3);
});

it('opens a rich action from the keyboard without hijacking descendant keys', () => {
  const onActivate = vi.fn();
  render(
    <ActionSurface aria-label="监测图表" onActivate={onActivate}>
      <span>调用量</span>
      <input aria-label="图表筛选" />
    </ActionSurface>
  );
  const surface = screen.getByRole('button', { name: '监测图表' });
  fireEvent.keyDown(surface, { key: 'Enter' });
  fireEvent.keyDown(surface, { key: ' ' });
  expect(onActivate).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  expect(onActivate).toHaveBeenCalledTimes(2);
});
