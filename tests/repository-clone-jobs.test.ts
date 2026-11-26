import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { ConnectionsService } from '@keeco/connections';
import {
  createRepositoryHostingConnector,
  type RepositoryHostingOptions
} from '@keeco/repository-hosting';
import type { RepositoryCloneView, RepositoryProvider } from '@keeco/contracts';

const operations = ['clone-jobs', 'clone-status', 'cancel-clone'];
async function fixture(provider: RepositoryProvider, recovery = false) {
  const grantedOperations = recovery
    ? [...operations, 'review-clone-recovery', 'recover-clone']
    : operations;
  const tenantId = newEntityId(),
    userId = newEntityId();
  let records: RepositoryCloneView[] = [];
  const get = vi.fn(async (actor: { tenantId: string; userId: string }, id: string) => {
    expect(actor).toEqual({ tenantId, userId });
    const job = records.find((job) => job.id === id);
    if (!job) throw Object.assign(Error('Private host details'), { code: 'project_denied' });
    return { ...job };
  });
  const cancel = vi.fn(async (actor: { tenantId: string; userId: string }, id: string) => {
    const job = await get(actor, id);
    const next = { ...job, status: 'canceling' as const };
    records = records.map((row) => (row.id === id ? next : row));
    return next;
  });
  const transport = { get: vi.fn(async () => ({ status: 200, json: { id: 1, login: 'owner' } })) };
  const jobs: NonNullable<RepositoryHostingOptions['cloneJobs']> = {
    list: async (actor) => {
      expect(actor).toEqual({ tenantId, userId });
      return records.map((job) => ({ ...job }));
    },
    get,
    cancel
  };
  if (recovery) {
    jobs.reviewRecovery = vi.fn(async (id, authority) => {
      await authority.revalidate();
      return {
        jobId: id,
        projectName: 'Recovered project',
        revision: 'a'.repeat(64),
        fileCount: 1,
        totalBytes: 4,
        unavailableReason: null
      };
    });
    jobs.recover = vi.fn<NonNullable<typeof jobs.recover>>(async (id, _revision, authority) => {
      await authority.revalidate();
      return {
        ...(await get({ tenantId, userId }, id)),
        status: 'completed',
        projectId: newEntityId()
      };
    });
  }
  const adapter = createRepositoryHostingConnector(repositoryProtocol(provider), {
    transport,
    cloneJobs: jobs
  });
  const service = new ConnectionsService({
    store: new InMemoryCredentialStore(),
    adapters: [adapter],
    resolveAccountId: async (_tenant, user) => user
  });
  const connection = await service.connect({
    tenantId,
    userId,
    connectorId: provider,
    visibility: 'personal',
    account: { accessToken: 'fixture-token', operations: grantedOperations }
  });
  const job: RepositoryCloneView = {
    id: newEntityId(),
    provider,
    connectionId: connection.connectionId,
    repository: 'owner/app',
    destination: 'Project',
    status: 'running',
    phase: 'receiving',
    phasePercent: 10,
    projectId: null,
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  records = [job];
  const invoke = (operation: string, input: Record<string, unknown> = {}, signal?: AbortSignal) =>
    service.invoke(
      tenantId,
      userId,
      {
        connectorId: provider,
        connectionId: connection.connectionId,
        operations: grantedOperations
      },
      operation,
      input,
      signal ? { signal } : {}
    );
  return {
    service,
    adapter,
    invoke,
    job,
    jobs,
    get,
    cancel,
    transport,
    tenantId,
    userId,
    records: (next: RepositoryCloneView[]) => {
      records = next;
    }
  };
}

for (const provider of ['github', 'gitee'] as const) {
  it(`${provider} exposes recovery only with a host and validates explicit confirmation against the original connection`, async () => {
    const f = await fixture(provider, true);
    try {
      expect(await f.invoke('review-clone-recovery', { jobId: f.job.id })).toMatchObject({
        recovery: { jobId: f.job.id, revision: 'a'.repeat(64) }
      });
      for (const input of [
        { jobId: f.job.id, expectedRevision: 'a'.repeat(64) },
        { jobId: f.job.id, expectedRevision: 'a'.repeat(64), confirm: false },
        { jobId: f.job.id, expectedRevision: 'bad', confirm: true }
      ])
        await expect(f.invoke('recover-clone', input)).rejects.toMatchObject({
          code: 'repository_invalid_input'
        });
      expect(f.jobs.recover).not.toHaveBeenCalled();
      expect(
        await f.invoke('recover-clone', {
          jobId: f.job.id,
          expectedRevision: 'a'.repeat(64),
          confirm: true
        })
      ).toMatchObject({ projectReady: true, pending: false });
      f.records([{ ...f.job, connectionId: newEntityId() }]);
      await expect(
        f.invoke('recover-clone', {
          jobId: f.job.id,
          expectedRevision: 'a'.repeat(64),
          confirm: true
        })
      ).rejects.toMatchObject({ code: 'repository_access_denied' });
      expect(f.jobs.recover).toHaveBeenCalledTimes(1);
      expect(f.transport.get).toHaveBeenCalledTimes(1);
    } finally {
      await f.service.close();
    }
  });
  it(`${provider} exposes only host-backed jobs and isolates connection/provider/actor without remote requests`, async () => {
    const f = await fixture(provider);
    try {
      expect(
        createRepositoryHostingConnector(repositoryProtocol(provider)).operations.map((op) => op.id)
      ).not.toContain('clone-status');
      const otherConnection = { ...f.job, id: newEntityId(), connectionId: newEntityId() };
      const otherProvider = {
        ...f.job,
        id: newEntityId(),
        provider: provider === 'github' ? ('gitee' as const) : ('github' as const)
      };
      f.records([f.job, otherConnection, otherProvider]);
      expect(await f.invoke('clone-jobs')).toEqual({ clones: [f.job], recentAccountLimit: 50 });
      for (const job of [otherConnection, otherProvider, { id: newEntityId() }]) {
        await expect(f.invoke('clone-status', { jobId: job.id })).rejects.toMatchObject({
          code: 'repository_access_denied'
        });
        await expect(f.invoke('cancel-clone', { jobId: job.id })).rejects.toMatchObject({
          code: 'repository_access_denied'
        });
      }
      expect(f.cancel).not.toHaveBeenCalled();
      await expect(
        f.service.invoke(
          f.tenantId,
          newEntityId(),
          {
            connectorId: provider,
            connectionId: f.job.connectionId,
            operations
          },
          'clone-status',
          { jobId: f.job.id }
        )
      ).rejects.toMatchObject({ code: 'connector_unauthorized' });
      expect(f.transport.get).toHaveBeenCalledTimes(1); // Only connecting the external account.
      f.get.mockRejectedValueOnce(new Error('private-storage-secret'));
      await expect(f.invoke('clone-status', { jobId: f.job.id })).rejects.toMatchObject({
        code: 'repository_clone_unavailable',
        message: '暂时无法确认克隆状态，请查询原任务，不要重新克隆。'
      });
    } finally {
      f.service.close();
    }
  });
  it(`${provider} distinguishes running/canceling/terminal jobs and bounds waits`, async () => {
    const f = await fixture(provider);
    try {
      expect(await f.invoke('clone-status', { jobId: f.job.id, waitMs: 10 })).toMatchObject({
        projectReady: false,
        pending: true
      });
      expect(await f.invoke('cancel-clone', { jobId: f.job.id })).toMatchObject({
        clone: { status: 'canceling' },
        projectReady: false,
        pending: true
      });
      for (const status of ['canceled', 'failed', 'interrupted'] as const) {
        f.records([{ ...f.job, status }]);
        expect(await f.invoke('clone-status', { jobId: f.job.id })).toMatchObject({
          projectReady: false,
          pending: false,
          clone: { status }
        });
      }
      f.records([{ ...f.job, status: 'completed', projectId: newEntityId() }]);
      expect(await f.invoke('clone-status', { jobId: f.job.id, waitMs: 20_000 })).toMatchObject({
        projectReady: true,
        pending: false
      });
      for (const input of [
        { jobId: 'bad' },
        { jobId: f.job.id, waitMs: 20_001 },
        { jobId: f.job.id, waitMs: -1 },
        { jobId: f.job.id, connectionId: newEntityId() }
      ])
        await expect(f.invoke('clone-status', input)).rejects.toMatchObject({
          code: 'repository_invalid_input'
        });
      await expect(f.invoke('clone-jobs', { tenantId: 'other' })).rejects.toMatchObject({
        code: 'repository_invalid_input'
      });
    } finally {
      f.service.close();
    }
  });
  it(`${provider} cancels status waits promptly and revalidates revocation before returning`, async () => {
    const f = await fixture(provider);
    try {
      const controller = new AbortController();
      const waiting = f.invoke(
        'clone-status',
        { jobId: f.job.id, waitMs: 20_000 },
        controller.signal
      );
      const rejected = expect(waiting).rejects.toBeDefined();
      await vi.waitFor(() => expect(f.get).toHaveBeenCalled());
      controller.abort();
      await rejected;
      expect(f.cancel).not.toHaveBeenCalled(); // Canceling observation never cancels the download.
      const reads = f.get.mock.calls.length;
      const revoked = f.invoke('clone-status', { jobId: f.job.id, waitMs: 100 });
      const denied = expect(revoked).rejects.toMatchObject({ code: 'connector_revoked' });
      await vi.waitFor(() => expect(f.get.mock.calls.length).toBeGreaterThan(reads));
      await f.service.disconnect(f.tenantId, f.userId, f.job.connectionId);
      await denied;
    } finally {
      f.service.close();
    }
  });
}
