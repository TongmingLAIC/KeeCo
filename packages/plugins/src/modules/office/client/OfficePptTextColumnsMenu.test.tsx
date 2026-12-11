import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { OfficePptTextColumnsMenu } from './OfficePptTextColumnsMenu';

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

const shape: OfficeElement = {
  elementId: 'shape-1',
  kind: 'shape',
  name: 'Body 1',
  capability: 'editableVerified',
  text: '正文',
  paragraphs: []
} as unknown as OfficeElement;

it('dispatches setTextColumns with the chosen count', () => {
  const apply = vi.fn();
  render(<OfficePptTextColumnsMenu session={session(apply)} element={shape} />);
  fireEvent.click(screen.getByRole('button', { name: '分栏' }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '文本列数' }), {
    target: { value: '3' }
  });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));
  expect(apply).toHaveBeenLastCalledWith('columns:shape-1:3', [
    { type: 'setTextColumns', elementId: 'shape-1', count: 3 }
  ]);
});

it('pre-fills the current column count and restores one column', () => {
  const apply = vi.fn();
  render(
    <OfficePptTextColumnsMenu session={session(apply)} element={{ ...shape, textColumns: 2 }} />
  );
  fireEvent.click(screen.getByRole('button', { name: '分栏' }));
  expect((screen.getByRole('spinbutton', { name: '文本列数' }) as HTMLInputElement).value).toBe(
    '2'
  );
  fireEvent.change(screen.getByRole('spinbutton', { name: '文本列数' }), {
    target: { value: '1' }
  });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));
  expect(apply).toHaveBeenLastCalledWith('columns:shape-1:1', [
    { type: 'setTextColumns', elementId: 'shape-1', count: 1 }
  ]);
});

it('disables the command for a non-shape element', () => {
  render(<OfficePptTextColumnsMenu session={session()} element={{ ...shape, kind: 'picture' }} />);
  expect((screen.getByRole('button', { name: '分栏' }) as HTMLButtonElement).disabled).toBe(true);
});
