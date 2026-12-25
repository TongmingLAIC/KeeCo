import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordStylesPane } from './OfficeWordStylesPane';

afterEach(cleanup);

const styles = [
  { id: 'Normal', name: 'Normal', default: true, format: { fontSizePt: 10.5 } },
  { id: 'Heading1', name: 'heading 1', format: { bold: true }, note: '16 磅' },
  { id: 'ThemeQuote', name: '引用样式' }
];

it('lists every declared style, marks the active one, and applies on click', () => {
  const apply = vi.fn();
  render(
    <OfficeWordStylesPane
      open
      styles={styles}
      activeStyle="Heading1"
      onApply={apply}
      onClose={vi.fn()}
    />
  );
  const list = screen.getByRole('listbox', { name: '段落样式列表' });
  const options = within(list).getAllByRole('option');
  expect(options).toHaveLength(3);
  expect(options[0]!.getAttribute('aria-selected')).toBe('false');
  expect(options[1]!.getAttribute('aria-selected')).toBe('true');
  // Built-in label wins; the declared name shows for an unknown id.
  expect(within(options[1]!).getByText('标题 1')).toBeTruthy();
  expect(within(options[2]!).getByText('引用样式')).toBeTruthy();
  expect(within(options[1]!).getByText(/16 磅/)).toBeTruthy();
  fireEvent.click(options[2]!);
  expect(apply).toHaveBeenCalledWith('ThemeQuote');
});

it('disables every option while locked and shows an empty hint when there are no styles', () => {
  const apply = vi.fn();
  const { rerender } = render(
    <OfficeWordStylesPane open styles={styles} locked onApply={apply} onClose={vi.fn()} />
  );
  for (const option of screen.getAllByRole('option'))
    expect((option as HTMLButtonElement).disabled).toBe(true);

  rerender(<OfficeWordStylesPane open styles={[]} onApply={apply} onClose={vi.fn()} />);
  expect(screen.getByText('此文档未声明段落样式')).toBeTruthy();
  expect(screen.queryByRole('listbox')).toBeNull();
});
