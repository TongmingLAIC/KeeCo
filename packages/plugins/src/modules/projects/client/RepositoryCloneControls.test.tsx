import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  ManagedConnection,
  RemoteRepositoryView,
  RepositoryCloneView
} from '@keeco/contracts';
import { RepositoryCloneControls, RepositoryCloneJobs } from './RepositoryCloneControls';
import { apiGet, apiCommand } from '@keeco/shared/api';
vi.mock('@keeco/shared/api', () => ({
  apiGet: vi.fn(),
  apiCommand: vi.fn(),
  createClientIdempotencyKey: () => 'clone-ui-request'
}));
const connection = {
  connectionId: '019a15af-3605-7400-91ec-ffc8191cc668',
  connectorId: 'github',
  grantedOperations: ['repositories']
} as ManagedConnection;
const repository = { provider: 'github', name: 'app', owner: 'owner' } as RemoteRepositoryView;
function show(node: React.ReactNode) {
  return render(
    <MemoryRouter>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        {node}
      </QueryClientProvider>
    </MemoryRouter>
  );
}
function catalog() {
  return { connectors: [{ connectorId: 'github', operations: [{ id: 'clone' }] }] };
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('uses native folder consent and explicitly grants cloning without submitting a client path', async () => {
  vi.mocked(apiGet).mockResolvedValue(catalog());
  vi.mocked(apiCommand).mockImplementation(async (path) =>
    path.endsWith('/choose')
      ? { selection: { token: 'selection-token', path: '/chosen/parent' } }
      : {}
  );
  show(<RepositoryCloneControls repository={repository} connection={connection} />);
  fireEvent.click(await screen.findByRole('button', { name: '克隆到本机' }));
  expect(
    (screen.getByRole('button', { name: /允许并开始克隆$/ }) as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '选择保存位置' }));
  await screen.findByText('/chosen/parent');
  fireEvent.click(await screen.findByRole('button', { name: /允许并开始克隆$/ }));
  await screen.findByText(/克隆任务已创建/);
  expect(apiCommand).toHaveBeenNthCalledWith(
    2,
    `/api/v1/connections/${connection.connectionId}/operations`,
    { operations: ['clone'] }
  );
  expect(apiCommand).toHaveBeenNthCalledWith(3, '/api/v1/repository-clones', {
    provider: 'github',
    connectionId: connection.connectionId,
    owner: 'owner',
    repo: 'app',
    directoryName: 'app',
    selectionToken: 'selection-token',
    commandKey: 'clone-ui-request'
  });
});
it('does not offer cloning without a host clone capability', async () => {
  vi.mocked(apiGet).mockResolvedValue({ connectors: [] });
  show(<RepositoryCloneControls repository={repository} connection={connection} />);
  await waitFor(() => expect(apiGet).toHaveBeenCalled());
  expect(screen.queryByRole('button', { name: '克隆到本机' })).toBeNull();
});
it('creates a managed project through the host capability without requesting a local folder', async () => {
  vi.mocked(apiGet).mockResolvedValue({
    connectors: [{ connectorId: 'github', operations: [{ id: 'clone-project' }] }]
  });
  vi.mocked(apiCommand).mockResolvedValue({});
  show(<RepositoryCloneControls repository={repository} connection={connection} />);
  fireEvent.click(await screen.findByRole('button', { name: '克隆为项目' }));
  expect(screen.queryByRole('button', { name: '选择保存位置' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), {
    target: { value: '代码项目 / 新版' }
  });
  fireEvent.click(screen.getByRole('button', { name: /允许并开始克隆$/ }));
  await screen.findByText(/克隆任务已创建/);
  expect(apiCommand).toHaveBeenCalledTimes(2);
  expect(apiCommand).toHaveBeenNthCalledWith(
    1,
    `/api/v1/connections/${connection.connectionId}/operations`,
    { operations: ['clone-project'] }
  );
  expect(apiCommand).toHaveBeenNthCalledWith(2, '/api/v1/repository-clones', {
    provider: 'github',
    connectionId: connection.connectionId,
    owner: 'owner',
    repo: 'app',
    name: '代码项目 / 新版',
    commandKey: 'clone-ui-request'
  });
});
function job(status: RepositoryCloneView['status']) {
  return {
    id: 'job',
    status,
    phase: 'finished',
    repository: 'owner/app',
    destination: '/chosen/app',
    phasePercent: null,
    projectId: 'project',
    error: null,
    createdAt: '2026-11-02T03:04:00.000Z',
    updatedAt: '2026-11-02T03:04:00.000Z'
  } as RepositoryCloneView;
}
it('shows when a clone job was created', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.endsWith('/connectors') ? catalog() : { clones: [job('completed')] }
  );
  show(<RepositoryCloneJobs />);
  await screen.findByText('owner/app');
  expect(document.querySelector('time[datetime="2026-11-02T03:04:00.000Z"]')).not.toBeNull();
});
it('shows when a clone job last made progress', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.endsWith('/connectors')
      ? catalog()
      : { clones: [{ ...job('running'), updatedAt: '2026-11-02T05:06:07.000Z' }] }
  );
  show(<RepositoryCloneJobs />);
  await screen.findByText('owner/app');
  expect(document.querySelector('time[datetime="2026-11-02T05:06:07.000Z"]')).not.toBeNull();
});
it('opens the bound project and closes the enclosing repository dialog', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.endsWith('/connectors') ? catalog() : { clones: [job('completed')] }
  );
  const onOpenProject = vi.fn();
  show(<RepositoryCloneJobs onOpenProject={onOpenProject} />);
  const link = await screen.findByRole('link', { name: '打开项目' });
  expect(link.getAttribute('href')).toBe('/session?project=project');
  fireEvent.click(link);
  expect(onOpenProject).toHaveBeenCalledOnce();
});
it('keeps cancellation pending until a terminal status arrives', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.endsWith('/connectors') ? catalog() : { clones: [job('canceling')] }
  );
  show(<RepositoryCloneJobs />);
  await screen.findByText('正在停止…');
  expect(screen.queryByText('已停止')).toBeNull();
  expect((screen.getByRole('button', { name: '停止克隆' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});
