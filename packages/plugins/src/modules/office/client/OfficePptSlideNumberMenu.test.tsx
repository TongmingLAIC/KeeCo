import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeSlide } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { OfficePptSlideNumberMenu } from './OfficePptSlideNumberMenu';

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

it('turns the slide number on with setSlideNumber', () => {
  const apply = vi.fn();
  render(<OfficePptSlideNumberMenu session={session(apply)} slide={slide} />);
  fireEvent.click(screen.getByRole('button', { name: '幻灯片编号' }));
  expect(apply).toHaveBeenLastCalledWith('slide-number:slide-1:true', [
    { type: 'setSlideNumber', slideId: 'slide-1', show: true }
  ]);
});

it('turns an existing number off', () => {
  const apply = vi.fn();
  render(
    <OfficePptSlideNumberMenu
      session={session(apply)}
      slide={{ ...slide, slideNumber: true } as OfficeSlide}
    />
  );
  const button = screen.getByRole('button', { name: '幻灯片编号' });
  expect(button.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button);
  expect(apply).toHaveBeenLastCalledWith('slide-number:slide-1:false', [
    { type: 'setSlideNumber', slideId: 'slide-1', show: false }
  ]);
});

it('disables the command when the slide is locked', () => {
  render(<OfficePptSlideNumberMenu session={session()} slide={slide} locked />);
  expect((screen.getByRole('button', { name: '幻灯片编号' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});
