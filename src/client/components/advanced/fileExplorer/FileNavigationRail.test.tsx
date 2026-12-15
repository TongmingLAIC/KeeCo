import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { FileNavigationRail } from './FileNavigationRail';

afterEach(cleanup);

it('docks a right-side rail with mirrored handle and keyboard resize directions', () => {
  render(
    <FileNavigationRail side="right">
      <p>tree</p>
    </FileNavigationRail>
  );
  const rail = screen.getByRole('complementary', { name: '文件资源管理器' });
  expect(rail.getAttribute('data-side')).toBe('right');
  const handle = screen.getByRole('separator', { name: '调整文件树宽度' });
  expect(handle.getAttribute('data-edge')).toBe('left');
  fireEvent.keyDown(handle, { key: 'ArrowLeft' });
  expect(handle.getAttribute('aria-valuenow')).toBe('276');
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  expect(handle.getAttribute('aria-valuenow')).toBe('260');
  fireEvent.click(screen.getByRole('button', { name: '收起文件树' }));
  expect(rail.getAttribute('data-collapsed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '展开文件树' }));
  expect(rail.getAttribute('data-collapsed')).toBe('false');
});
