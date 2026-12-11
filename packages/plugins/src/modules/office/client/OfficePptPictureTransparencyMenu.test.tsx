import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import {
  OfficePptPictureTransparencyMenu,
  validPictureTransparency
} from './OfficePptPictureTransparencyMenu';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

const picture = {
  elementId: 'picture-1',
  name: '图片 1',
  kind: 'picture'
} as OfficeElement;

function session() {
  return { apply: vi.fn() } as unknown as OfficeSession;
}

it('accepts only 0..100 percent values', () => {
  expect(validPictureTransparency(0)).toBe(true);
  expect(validPictureTransparency(100)).toBe(true);
  expect(validPictureTransparency(-1)).toBe(false);
  expect(validPictureTransparency(101)).toBe(false);
  expect(validPictureTransparency(Number.NaN)).toBe(false);
});

it('stays disabled until a picture is selected', () => {
  render(<OfficePptPictureTransparencyMenu session={session()} />);
  expect(screen.getByRole('button', { name: '图片透明度' }).hasAttribute('disabled')).toBe(true);
});

it('dispatches the chosen transparency for the selected picture', () => {
  const officeSession = session();
  render(<OfficePptPictureTransparencyMenu session={officeSession} element={picture} />);
  fireEvent.click(screen.getByRole('button', { name: '图片透明度' }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '透明度百分比' }), {
    target: { value: '35' }
  });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));

  expect(officeSession.apply).toHaveBeenCalledWith('alpha:picture-1:35', [
    { type: 'setPictureTransparency', elementId: 'picture-1', transparency: 35 }
  ]);
});

it('opens at the current fade and clears it by resetting to zero', () => {
  const officeSession = session();
  const faded = { ...picture, transparency: 40 } as OfficeElement;
  render(<OfficePptPictureTransparencyMenu session={officeSession} element={faded} />);
  fireEvent.click(screen.getByRole('button', { name: '图片透明度' }));
  expect((screen.getByRole('spinbutton', { name: '透明度百分比' }) as HTMLInputElement).value).toBe(
    '40'
  );
  fireEvent.click(screen.getByRole('button', { name: '重置' }));
  fireEvent.click(screen.getByRole('button', { name: '应用' }));

  expect(officeSession.apply).toHaveBeenCalledWith('alpha:picture-1:0', [
    { type: 'setPictureTransparency', elementId: 'picture-1', transparency: 0 }
  ]);
});
