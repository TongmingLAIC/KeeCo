import { render, waitFor } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { AgentDebugConversationContext } from '@keeco/shared/pluginUI/agentDebug';
import { marketAgentEditorPath, marketWorkflowEditorPath } from '@keeco/shared/menu/marketRoutes';
import routes from './contributions/route.pages';

const workbench = vi.hoisted(() => vi.fn((_props: unknown) => null));
vi.mock('./agentWorkflow', () => ({ AgentWorkflowAuthoring: workbench }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: { tenantId: 'tenant' } }) }));

it.each([
  [marketAgentEditorPath, 'studio', ['agent.manage']],
  [marketWorkflowEditorPath, 'workflow', ['workflow.author', 'agent.manage']]
] as const)(
  'opens %s in the current tenant with the host debug conversation',
  async (path, kind, permissions) => {
    const route = routes.value.find((entry) => entry.path === path)!;
    expect(route.requireAnyPermission).toEqual(permissions);
    const { default: Page } = await route.load();
    const Debug = () => null;
    const origin = { pathname: '/market/workflows', search: '?q=sales' };
    render(
      <MemoryRouter
        initialEntries={[
          { pathname: path, search: '?id=resource', state: { marketReturnTo: origin } }
        ]}
      >
        <AgentDebugConversationContext.Provider value={Debug}>
          <Page />
        </AgentDebugConversationContext.Provider>
      </MemoryRouter>
    );
    expect(workbench.mock.calls.at(-1)?.[0]).toMatchObject({
      kind,
      tenantId: 'tenant',
      resourceId: 'resource',
      surface: 'market',
      DebugConversation: Debug,
      navigation: expect.objectContaining({ workflowLibraryHref: '/market/workflows?q=sales' })
    });
  }
);

it.each([
  ['?id=wf', '/market/workflow?id=wf'],
  ['?id=wf&plugin=tool', '/market/workflows?id=wf&plugin=tool']
])('keeps the workflow detail origin when redirecting %s', async (search, expected) => {
  const route = routes.value.find((entry) => entry.path === '/market/workflows/detail')!;
  const { default: Page } = await route.load();
  const state = { marketReturnTo: { pathname: '/market/workflows' } };
  const router = createMemoryRouter(
    [
      { path: route.path, element: <Page /> },
      { path: '*', element: null }
    ],
    { initialEntries: [{ pathname: route.path, search, state }] }
  );
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(router.state.historyAction).toBe('REPLACE'));
  expect(router.state.location.pathname + router.state.location.search).toBe(expected);
  expect(router.state.location.state).toEqual(state);
});
