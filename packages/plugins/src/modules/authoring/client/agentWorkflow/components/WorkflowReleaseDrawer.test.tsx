import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { workflowAuthoring } from '@keeco/shared/pluginUI/workflowAuthoring';
const { workflowApi } = workflowAuthoring!;
import { WorkflowReleaseDrawer } from './WorkflowReleaseDrawer';

vi.mock('@keeco/plugins/workflows/client/api/workflow', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/plugins/workflows/client/api/workflow')>();
  return {
    ...actual,
    workflowApi: {
      listProductionReleases: vi.fn(),
      validateProductionCandidate: vi.fn(),
      admitProductionCandidate: vi.fn(),
      createProductionRelease: vi.fn()
    }
  };
});

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({
      matches: true,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  });
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(workflowApi.listProductionReleases).mockResolvedValue([]);
});
afterEach(cleanup);

describe('workflow publication preparation', () => {
  it('does not imply missing safety evidence passed', async () => {
    const prepare = vi.fn().mockResolvedValue({ candidate: { id: 'candidate' } });
    vi.mocked(workflowApi.validateProductionCandidate).mockResolvedValue([]);
    vi.mocked(workflowApi.admitProductionCandidate).mockResolvedValue({
      decision: { outcome: 'denied', reasonCodes: ['evidence_missing.safety'] }
    } as Awaited<ReturnType<typeof workflowApi.admitProductionCandidate>>);
    render(
      <AntApp>
        <WorkflowReleaseDrawer
          open
          workflowId="workflow"
          prepareCandidate={prepare}
          onClose={vi.fn()}
        />
      </AntApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '校验并发布' }));
    expect(await screen.findByText(/尚未提供对应的校验记录/)).toBeTruthy();
    expect(workflowApi.createProductionRelease).not.toHaveBeenCalled();
  });
  it('waits for saved and resolved candidate facts before validating that exact candidate', async () => {
    let finish!: (value: Awaited<ReturnType<typeof workflowApi.createProductionCandidate>>) => void;
    const prepare = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof workflowApi.createProductionCandidate>>>(
          (resolve) => {
            finish = resolve;
          }
        )
    );
    vi.mocked(workflowApi.validateProductionCandidate).mockRejectedValue(new Error('校验暂不可用'));
    render(
      <AntApp>
        <WorkflowReleaseDrawer
          open
          workflowId="workflow"
          prepareCandidate={prepare}
          onClose={vi.fn()}
        />
      </AntApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '校验并发布' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    expect(workflowApi.validateProductionCandidate).not.toHaveBeenCalled();
    finish({ candidate: { id: 'pinned-candidate' } } as Awaited<
      ReturnType<typeof workflowApi.createProductionCandidate>
    >);
    await waitFor(() =>
      expect(workflowApi.validateProductionCandidate).toHaveBeenCalledWith(
        'workflow',
        'pinned-candidate'
      )
    );
    expect(await screen.findByText('校验暂不可用')).toBeTruthy();
    expect(workflowApi.admitProductionCandidate).not.toHaveBeenCalled();
    expect(workflowApi.createProductionRelease).not.toHaveBeenCalled();
  });

  it('stops before admission if plugin preparation fails and shows readable guidance', async () => {
    const prepare = vi.fn().mockRejectedValue(new Error('workflow_plugin_resolution_incomplete'));
    render(
      <AntApp>
        <WorkflowReleaseDrawer
          open
          workflowId="workflow"
          prepareCandidate={prepare}
          onClose={vi.fn()}
        />
      </AntApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '校验并发布' }));
    expect(await screen.findByText(/工作流引用的插件尚未准备完成/)).toBeTruthy();
    expect(screen.queryByText('workflow_plugin_resolution_incomplete')).toBeNull();
    expect(workflowApi.validateProductionCandidate).not.toHaveBeenCalled();
    expect(workflowApi.createProductionRelease).not.toHaveBeenCalled();
  });

  it('names who published and who revoked a release in the history', async () => {
    vi.mocked(workflowApi.listProductionReleases).mockResolvedValue([
      {
        id: 'release-1',
        workflowId: 'workflow',
        revisionId: 'revision',
        revisionDigest: 'digest',
        channel: 'stable',
        releaseNotes: '首次发布',
        rolloutConstraints: [],
        createdBy: 'alice',
        createdAt: '2026-12-01T00:00:00.000Z',
        revoked: true,
        revocationReasonCode: 'operator_rollback',
        revokedBy: 'bob',
        revokedAt: '2026-12-02T00:00:00.000Z'
      }
    ]);
    render(
      <AntApp>
        <WorkflowReleaseDrawer
          open
          workflowId="workflow"
          prepareCandidate={vi.fn()}
          onClose={vi.fn()}
        />
      </AntApp>
    );
    // The release read carries createdBy and revokedBy; the history must name
    // who published and who revoked instead of showing the timestamps alone.
    expect(await screen.findByText(/发布人.*alice/)).toBeTruthy();
    expect(screen.getByText(/撤销人.*bob/)).toBeTruthy();
  });
});
