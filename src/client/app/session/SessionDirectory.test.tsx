import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';
import { SessionDirectory, type DirectoryRow } from './SessionDirectory';

function show(row: DirectoryRow) {
  render(
    <MemoryRouter>
      <SessionDirectory rows={[row]} />
    </MemoryRouter>
  );
  return screen.getByRole('link', { name: /周会/ });
}

it('marks an archived session and names its external agent source', () => {
  // The desktop session rows (SessionLayout, PinnedSessions) render the external
  // agent badge and the 归档 marker; the directory rows must not drop them.
  const link = show({
    id: 'session-1',
    title: '周会纪要',
    href: '/session/session-1',
    lifecycle: 'archived',
    externalAgent: { provider: 'claude-code' }
  } as DirectoryRow);
  expect(within(link).getByText('归档')).toBeTruthy();
  expect(within(link).getByTitle(/Claude/)).toBeTruthy();
});
