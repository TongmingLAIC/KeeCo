import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ManagementScopeContext } from '../shared/auth/ManagementScopeContext';
import { useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';

afterEach(cleanup);

function ScopeProbe() {
  return <output>{useAdminRouteQuery().tid || 'none'}</output>;
}

it('resolves an entry without tid from the verified management scope', () => {
  render(
    <MemoryRouter initialEntries={['/tenant/enterprise-integration']}>
      <ManagementScopeContext.Provider value={{ tenantId: 'verified-enterprise' }}>
        <ScopeProbe />
      </ManagementScopeContext.Provider>
    </MemoryRouter>
  );
  expect(screen.getByRole('status').textContent).toBe('verified-enterprise');
});

it('does not infer a tenant when no management credential has been projected', () => {
  render(
    <MemoryRouter>
      <ScopeProbe />
    </MemoryRouter>
  );
  expect(screen.getByRole('status').textContent).toBe('none');
});

it('retains an explicit route scope for the credential boundary to validate', () => {
  render(
    <MemoryRouter initialEntries={['/tenant?tid=requested-enterprise']}>
      <ManagementScopeContext.Provider value={{ tenantId: 'verified-enterprise' }}>
        <ScopeProbe />
      </ManagementScopeContext.Provider>
    </MemoryRouter>
  );
  expect(screen.getByRole('status').textContent).toBe('requested-enterprise');
});
