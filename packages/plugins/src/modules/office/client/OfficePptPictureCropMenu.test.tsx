import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { OfficePptPictureCropMenu, validPictureCrop } from './OfficePptPictureCropMenu';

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

const picture: OfficeElement = {
  elementId: 'pic-1',
  kind: 'picture',
  name: 'Picture 1',
  capability: 'preserveOnly',
  text: '',
  paragraphs: []
} as unknown as OfficeElement;

it('accepts insets that leave each axis visible and rejects full trims', () => {
  expect(validPictureCrop({ left: 10, top: 5, right: 10, bottom: 5 })).toBe(true);
  expect(validPictureCrop({ left: 0, top: 0, right: 0, bottom: 0 })).toBe(true);
  expect(validPictureCrop({ left: 50, top: 0, right: 50, bottom: 0 })).toBe(false);
  expect(validPictureCrop({ left: 0, top: 60, right: 0, bottom: 60 })).toBe(false);
  expect(validPictureCrop({ left: 100, top: 0, right: 0, bottom: 0 })).toBe(false);
});

it('dispatches setPictureCrop with the edited insets', () => {
  const apply = vi.fn();
  render(<OfficePptPictureCropMenu session={session(apply)} element={picture} />);
  fireEvent.click(screen.getByRole('button', { name: '裁剪' }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '左边裁剪百分比' }), {
    target: { value: '15' }
  });
  fireEvent.change(screen.getByRole('spinbutton', { name: '上边裁剪百分比' }), {
    target: { value: '5' }
  });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));
  expect(apply).toHaveBeenLastCalledWith('crop:pic-1:15,5,0,0', [
    { type: 'setPictureCrop', elementId: 'pic-1', crop: { left: 15, top: 5, right: 0, bottom: 0 } }
  ]);
});

it('pre-fills the current crop and can reset it', () => {
  const apply = vi.fn();
  render(
    <OfficePptPictureCropMenu
      session={session(apply)}
      element={{ ...picture, crop: { left: 20, top: 0, right: 0, bottom: 0 } }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '裁剪' }));
  expect(
    (screen.getByRole('spinbutton', { name: '左边裁剪百分比' }) as HTMLInputElement).value
  ).toBe('20');
  fireEvent.click(screen.getByRole('button', { name: '重置裁剪' }));
  expect(apply).toHaveBeenLastCalledWith('crop:pic-1:0,0,0,0', [
    { type: 'setPictureCrop', elementId: 'pic-1', crop: { left: 0, top: 0, right: 0, bottom: 0 } }
  ]);
});

it('disables the command for a non-picture element', () => {
  render(<OfficePptPictureCropMenu session={session()} element={{ ...picture, kind: 'shape' }} />);
  expect((screen.getByRole('button', { name: '裁剪' }) as HTMLButtonElement).disabled).toBe(true);
});
