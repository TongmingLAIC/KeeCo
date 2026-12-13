import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import { OfficePptPictureAdjustMenu, validPictureLum } from './OfficePptPictureAdjustMenu';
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

it('accepts only -100..100 percent offsets', () => {
  expect(validPictureLum({ brightness: 0, contrast: 0 })).toBe(true);
  expect(validPictureLum({ brightness: -100, contrast: 100 })).toBe(true);
  expect(validPictureLum({ brightness: 101, contrast: 0 })).toBe(false);
  expect(validPictureLum({ brightness: 0, contrast: -101 })).toBe(false);
  expect(validPictureLum({ brightness: Number.NaN, contrast: 0 })).toBe(false);
});

it('stays disabled until a picture is selected', () => {
  render(<OfficePptPictureAdjustMenu session={session()} />);
  const trigger = screen.getByRole('button', { name: '图片校正' });
  expect(trigger.hasAttribute('disabled')).toBe(true);
});

it('applies brightness and contrast to the selected picture', () => {
  const officeSession = session();
  render(<OfficePptPictureAdjustMenu session={officeSession} element={picture} />);
  fireEvent.click(screen.getByRole('button', { name: '图片校正' }));

  const brightness = screen.getByRole('spinbutton', { name: '亮度百分比' });
  const contrast = screen.getByRole('spinbutton', { name: '对比度百分比' });
  fireEvent.change(brightness, { target: { value: '20' } });
  fireEvent.change(contrast, { target: { value: '-15' } });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));

  expect(officeSession.apply).toHaveBeenCalledWith('lum:picture-1:20,-15', [
    { type: 'setPictureLum', elementId: 'picture-1', brightness: 20, contrast: -15 }
  ]);
});

it('clears an existing adjustment by applying 0/0', () => {
  const officeSession = session();
  const adjusted = { ...picture, lum: { brightness: 20, contrast: -15 } } as OfficeElement;
  render(<OfficePptPictureAdjustMenu session={officeSession} element={adjusted} />);
  fireEvent.click(screen.getByRole('button', { name: '图片校正' }));
  expect((screen.getByRole('spinbutton', { name: '亮度百分比' }) as HTMLInputElement).value).toBe(
    '20'
  );
  fireEvent.click(screen.getByRole('button', { name: '重置' }));
  fireEvent.click(screen.getByRole('button', { name: '应用' }));

  expect(officeSession.apply).toHaveBeenCalledWith('lum:picture-1:0,0', [
    { type: 'setPictureLum', elementId: 'picture-1', brightness: 0, contrast: 0 }
  ]);
});

it('does not open for a non-picture selection', () => {
  render(
    <OfficePptPictureAdjustMenu
      session={session()}
      element={{ elementId: 'shape-1', name: '标题', kind: 'shape' } as OfficeElement}
    />
  );
  expect(screen.getByRole('button', { name: '图片校正' }).hasAttribute('disabled')).toBe(true);
});
