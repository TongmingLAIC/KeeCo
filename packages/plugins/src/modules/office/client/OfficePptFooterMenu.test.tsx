import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeSlide } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { OfficePptFooterMenu } from './OfficePptFooterMenu';

afterEach(cleanup);

function session(apply = vi.fn()) {
  return {
    apply,
    busy: false,
    conflict: false,
    uncertain: false,
    awaitingRefresh: false
  } as unknown as OfficeSession;
}

const slide = { slideId: 'slide-1', elements: [] } as unknown as OfficeSlide;

it('dispatches setSlideFooter with the typed text', () => {
  const apply = vi.fn();
  render(<OfficePptFooterMenu session={session(apply)} slide={slide} />);
  fireEvent.click(screen.getByRole('button', { name: '页脚' }));
  fireEvent.change(screen.getByRole('textbox', { name: '页脚文字' }), {
    target: { value: '机密 · 2026' }
  });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));
  expect(apply).toHaveBeenLastCalledWith('footer:slide-1:机密 · 2026', [
    { type: 'setSlideFooter', slideId: 'slide-1', text: '机密 · 2026' }
  ]);
});

it('pre-fills the current footer and clears it', () => {
  const apply = vi.fn();
  render(
    <OfficePptFooterMenu
      session={session(apply)}
      slide={{ ...slide, footer: '第一版' } as OfficeSlide}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '页脚' }));
  expect((screen.getByRole('textbox', { name: '页脚文字' }) as HTMLInputElement).value).toBe(
    '第一版'
  );
  fireEvent.click(screen.getByRole('button', { name: '移除页脚' }));
  expect(apply).toHaveBeenLastCalledWith('footer:slide-1:', [
    { type: 'setSlideFooter', slideId: 'slide-1', text: '' }
  ]);
});

it('disables the command when the slide is locked', () => {
  render(<OfficePptFooterMenu session={session()} slide={slide} locked />);
  expect((screen.getByRole('button', { name: '页脚' }) as HTMLButtonElement).disabled).toBe(true);
});
