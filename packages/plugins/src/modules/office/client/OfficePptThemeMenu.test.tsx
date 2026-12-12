import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeRearrangeTheme } from '@keeco/shared/api/types/office';
import { OfficePptThemeMenu } from './OfficePptThemeMenu';

afterEach(cleanup);

const themes: Record<string, OfficeRearrangeTheme> = {
  briefing: {
    name: '商务汇报',
    ink: '1C2834',
    paper: 'F7F4EF',
    accent: '8C3A2F',
    variants: [
      { id: 'default', name: '商务汇报', ink: '1C2834', paper: 'F7F4EF', accent: '8C3A2F' },
      { id: 'business', name: '简约商务', ink: '19344B', paper: 'FFFFFF', accent: '396FC5' }
    ]
  },
  civic: {
    name: '政务',
    ink: '2B2B2B',
    paper: 'FFF8F6',
    accent: 'C00000',
    variants: [
      { id: 'default', name: '政务', ink: '2B2B2B', paper: 'FFF8F6', accent: 'C00000' },
      { id: 'government', name: '政务庄重', ink: '33201C', paper: 'FFFCF8', accent: 'AF1E2D' }
    ]
  }
};

it('applies a structural theme when its swatch is clicked', () => {
  const onApply = vi.fn();
  render(<OfficePptThemeMenu themes={themes} onApply={onApply} />);
  fireEvent.click(screen.getByRole('button', { name: '更换主题' }));
  fireEvent.click(screen.getByRole('button', { name: '应用主题 政务' }));
  expect(onApply).toHaveBeenCalledWith('civic', undefined);
});

it('applies a color variant with both theme and variant ids', () => {
  const onApply = vi.fn();
  render(<OfficePptThemeMenu themes={themes} onApply={onApply} />);
  fireEvent.click(screen.getByRole('button', { name: '更换主题' }));
  fireEvent.click(screen.getByRole('button', { name: '应用主题 商务汇报 · 简约商务' }));
  expect(onApply).toHaveBeenCalledWith('briefing', 'business');
});

it('stays disabled without a committed deck and falls back to a roadmap item', () => {
  render(<OfficePptThemeMenu themes={themes} disabled />);
  const trigger = screen.getByRole('button', { name: '更换主题' }) as HTMLButtonElement;
  expect(trigger.disabled).toBe(true);
  fireEvent.click(trigger);
  // Disabled never opens the palette.
  expect(screen.queryByRole('group', { name: '更换主题' })).toBeNull();
});

it('renders a roadmap item when the host advertises no structural themes', () => {
  render(<OfficePptThemeMenu themes={{}} onApply={vi.fn()} />);
  expect(screen.getByLabelText('更换主题 · 此功能暂未接入')).toBeTruthy();
});

it('marks the active theme without resending it on the variant row', () => {
  render(<OfficePptThemeMenu themes={themes} active="civic" onApply={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '更换主题' }));
  expect(screen.getByRole('button', { name: '应用主题 政务' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  expect(
    screen.getByRole('button', { name: '应用主题 商务汇报' }).getAttribute('aria-pressed')
  ).toBe('false');
});
