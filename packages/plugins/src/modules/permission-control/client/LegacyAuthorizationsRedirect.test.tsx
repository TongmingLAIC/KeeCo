import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { LegacyAuthorizationsRedirect } from './LegacyAuthorizationsRedirect';

afterEach(cleanup);
function Destination() {
  const location = useLocation();
  return (
    <output>
      {location.pathname + location.search + location.hash}|{location.state?.returnTo}
    </output>
  );
}

it.each([
  ['?executorKey=external%3Acodex&capability=project.read', '/settings/capabilities/plugins'],
  ['?view=waiting', '/']
])('migrates the old authorization link %s and retains navigation state', (search, expected) => {
  render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: '/authorizations',
          search,
          hash: '#record',
          state: { returnTo: '/session/original' }
        }
      ]}
    >
      <Routes>
        <Route path="/authorizations" element={<LegacyAuthorizationsRedirect />} />
        <Route path="*" element={<Destination />} />
      </Routes>
    </MemoryRouter>
  );
  expect(screen.getByRole('status').textContent).toBe(`${expected}|/session/original`);
});
