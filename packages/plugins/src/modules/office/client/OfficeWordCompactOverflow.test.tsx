import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordCompactOverflow } from './OfficeWordCompactOverflow';

afterEach(cleanup);

it('shows the six reference line-spacing presets and forwards the selected existing format command', async () => {
  const onChange = vi.fn();
  render(
    <OfficeWordCompactOverflow
      id="overflow"
      format={{ lineSpacingPercent: 130 }}
      mixed={new Set()}
      disabled={false}
      onChange={onChange}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '行距' }));
  const menu = await screen.findByRole('menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent)
  ).toEqual(['1', '1.15', '1.3', '1.5', '2', '3']);
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(within(menu).getByRole('menuitem', { name: '1.5' }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ lineSpacingPercent: 150 });
});

it('offers distributed alignment alongside the four paragraph alignments', async () => {
  const onChange = vi.fn();
  render(
    <OfficeWordCompactOverflow
      id="overflow"
      format={{ align: 'center' }}
      mixed={new Set()}
      disabled={false}
      onChange={onChange}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '对齐' }));
  const menu = await screen.findByRole('menu');
  expect(within(menu).getAllByRole('menuitem')).toHaveLength(5);
  const distributed = within(menu).getByRole('menuitem', { name: '分散对齐' });
  expect(distributed.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(distributed);
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ align: 'distribute' });
  fireEvent.click(within(menu).getByRole('menuitem', { name: '右对齐' }));
  expect(onChange).toHaveBeenLastCalledWith({ align: 'right' });
});
