import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { OfficePptPageSettings } from './OfficePptStartMenus';

afterEach(cleanup);

it('keeps 设置背景 as a roadmap item when no background picker is supplied', () => {
  render(<OfficePptPageSettings slideSize="widescreen" />);
  fireEvent.click(screen.getByRole('button', { name: '页面设置' }));
  const placeholder = screen.getByRole('button', { name: '设置背景' });
  expect(placeholder.closest('.office-pending-command')).not.toBeNull();
});

it('renders the real background picker once the editor threads it in', () => {
  render(
    <OfficePptPageSettings
      slideSize="widescreen"
      backgroundAction={<button type="button" aria-label="设置背景" />}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '页面设置' }));
  const action = screen.getByRole('button', { name: '设置背景' });
  expect(action.closest('.office-pending-command')).toBeNull();
});
