import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import { OfficePptShapePresetMenu } from './OfficePptShapePresetMenu';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

const shape = {
  elementId: 'shape-1',
  name: '矩形 1',
  kind: 'shape',
  capability: 'editableVerified',
  shapePreset: 'rect'
} as OfficeElement;

function session() {
  return { apply: vi.fn() } as unknown as OfficeSession;
}

it('stays disabled until an editable shape is selected', () => {
  render(<OfficePptShapePresetMenu session={session()} />);
  expect(screen.getByRole('button', { name: '更改形状' }).hasAttribute('disabled')).toBe(true);
});

it('stays disabled for a picture even when one is selected', () => {
  const picture = { ...shape, kind: 'picture' } as OfficeElement;
  render(<OfficePptShapePresetMenu session={session()} element={picture} />);
  expect(screen.getByRole('button', { name: '更改形状' }).hasAttribute('disabled')).toBe(true);
});

it('sends a setShapePreset command when a different preset is chosen', () => {
  const officeSession = session();
  render(<OfficePptShapePresetMenu session={officeSession} element={shape} />);
  fireEvent.click(screen.getByRole('button', { name: '更改形状' }));
  fireEvent.click(screen.getByRole('button', { name: '椭圆' }));
  expect(officeSession.apply).toHaveBeenCalledWith('preset:shape-1:ellipse', [
    { type: 'setShapePreset', elementId: 'shape-1', preset: 'ellipse' }
  ]);
});

it('does not resend the preset the shape already has', () => {
  const officeSession = session();
  render(<OfficePptShapePresetMenu session={officeSession} element={shape} />);
  fireEvent.click(screen.getByRole('button', { name: '更改形状' }));
  fireEvent.click(screen.getByRole('button', { name: '矩形' }));
  expect(officeSession.apply).not.toHaveBeenCalled();
});
