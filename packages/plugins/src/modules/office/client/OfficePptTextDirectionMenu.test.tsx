import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { OfficePptTextDirectionMenu } from './OfficePptTextDirectionMenu';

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

it('dispatches setTextDirection with the chosen direction', () => {
  const apply = vi.fn();
  render(<OfficePptTextDirectionMenu session={session(apply)} element={shape} />);
  fireEvent.click(screen.getByRole('button', { name: '文字方向' }));
  fireEvent.click(screen.getByRole('button', { name: '竖排文字' }));
  expect(apply).toHaveBeenLastCalledWith('direction:shape-1:vert', [
    { type: 'setTextDirection', elementId: 'shape-1', direction: 'vert' }
  ]);
});

it('marks the current direction as pressed', () => {
  render(
    <OfficePptTextDirectionMenu
      session={session()}
      element={{ ...shape, textDirection: 'eaVert' }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '文字方向' }));
  expect(screen.getByRole('button', { name: '东亚竖排' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
});

it('disables the command for a non-shape element', () => {
  render(
    <OfficePptTextDirectionMenu session={session()} element={{ ...shape, kind: 'picture' }} />
  );
  expect((screen.getByRole('button', { name: '文字方向' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});
