import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import { OfficePptPictureGrayscaleMenu } from './OfficePptPictureGrayscaleMenu';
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

it('stays disabled until a picture is selected', () => {
  render(<OfficePptPictureGrayscaleMenu session={session()} />);
  expect(screen.getByRole('button', { name: '图片灰度' }).hasAttribute('disabled')).toBe(true);
});

it('turns grayscale on for a colour picture', () => {
  const officeSession = session();
  render(<OfficePptPictureGrayscaleMenu session={officeSession} element={picture} />);
  fireEvent.click(screen.getByRole('button', { name: '图片灰度' }));

  expect(officeSession.apply).toHaveBeenCalledWith('gray:picture-1:true', [
    { type: 'setPictureGrayscale', elementId: 'picture-1', grayscale: true }
  ]);
});

it('toggles a grayscale picture back to colour', () => {
  const officeSession = session();
  const gray = { ...picture, grayscale: true } as OfficeElement;
  render(<OfficePptPictureGrayscaleMenu session={officeSession} element={gray} />);
  const trigger = screen.getByRole('button', { name: '图片灰度' });
  expect(trigger.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(trigger);

  expect(officeSession.apply).toHaveBeenCalledWith('gray:picture-1:false', [
    { type: 'setPictureGrayscale', elementId: 'picture-1', grayscale: false }
  ]);
});
