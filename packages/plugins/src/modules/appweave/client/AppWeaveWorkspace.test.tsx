import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import AppWeaveWorkspace from './AppWeaveWorkspace';

const apiGet = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiGet }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', id: 'owner', tenantId: 'tenant' } })
}));
afterEach(cleanup);
it('shows per-profile coverage in the selected capture without exposing raw network events', async () => {
  const result = {
    id: 'capture-id',
    kind: 'capture',
    state: 'done',
    detail: {
      profiles: [
        {
          profileId: 'capture-page',
          interactionCount: 5,
          networkEventCount: 7,
          headers: { cookie: 'private-cookie' }
        }
      ]
    }
  };
  const call = {
    itemId: 'first',
    kind: 'call',
    sessionId: 'one',
    payload: {
      status: 'succeeded',
      tool: 'plugin.native-local',
      receipt: {
        parameters: { operation: 'appweave.capture' },
        output: { isError: false, value: { structuredContent: { result } } }
      }
    }
  };
  apiGet.mockImplementation(async (url: string) =>
    url.endsWith('/items') ? { items: [call] } : { sessions: [] }
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/market/appweave?session=one&view=tasks']}>
        <AppWeaveWorkspace Header={() => null} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: /网站录制/ }));
  const dialog = within(await screen.findByRole('dialog', { name: '调用证据' }));
  expect(dialog.getByText('capture-page')).toBeTruthy();
  expect(dialog.getByText('7')).toBeTruthy();
  expect(dialog.queryByText(/private-cookie/)).toBeNull();
});

it('checks a candidate against the complete material and takes only the chosen mapping to the review', async () => {
  const content = JSON.stringify({
    mappings: [
      { entity: '负责人', table: 'agents', status: 'candidate' },
      { entity: '工单', table: 'tickets', status: 'verified' }
    ]
  });
  const call = {
    itemId: 'read',
    kind: 'call',
    sessionId: 'one',
    payload: {
      status: 'succeeded',
      tool: 'appweave.task.read',
      receipt: {
        output: {
          path: 'workspace/reconcile/001_ticket/result.json',
          sourceTrust: 'external',
          content,
          nextOffset: null
        }
      }
    }
  };
  apiGet.mockImplementation(async (url: string) =>
    url.endsWith('/items') ? { items: [call] } : { sessions: [] }
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/market/appweave?session=one&view=mapping']}>
        <AppWeaveWorkspace Header={() => null} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const row = await screen.findByRole('row', { name: /负责人.*agents.*候选/ });
  expect(screen.getByRole('row', { name: /工单.*tickets.*已验证/ })).toBeTruthy();
  fireEvent.click(within(row).getByRole('button', { name: '复核意见' }));
  const dialog = within(await screen.findByRole('dialog', { name: '映射冲突复核' }));
  expect(dialog.getByText('负责人 → agents')).toBeTruthy();
  const confirm = dialog.getByRole('button', { name: '到会话中复核' }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.change(dialog.getByRole('textbox', { name: '复核意见' }), {
    target: { value: '核对负责人编号' }
  });
  expect(confirm.disabled).toBe(false);
});
