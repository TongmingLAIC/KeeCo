import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { AgentDraftSessionActions } from './AgentDraftSessionActions';

vi.mock('@keeco/shared/auth', () => ({ useCurrentUser: () => ({ id: 'owner' }) }));
vi.mock('@keeco/shared/auth/useManagementScopes', () => ({
  useManagementScopes: () => ({ scopes: [{ tenantId: 'installed' }] })
}));

it('only offers draft review in the enterprise with console access', () => {
  const actions = (tenantId: string) => (
    <MemoryRouter>
      <AgentDraftSessionActions
        sessionId="session"
        target={{ tenantId, agentId: 'agent', version: 1 }}
        items={[]}
      />
    </MemoryRouter>
  );
  const view = render(actions('installed'));
  expect(screen.getByRole('button', { name: '核对草稿修改' })).toBeTruthy();
  view.rerender(actions('uninstalled'));
  expect(screen.queryByRole('button', { name: '核对草稿修改' })).toBeNull();
  expect(screen.queryByRole('button', { name: '返回智能体' })).toBeNull();
});
