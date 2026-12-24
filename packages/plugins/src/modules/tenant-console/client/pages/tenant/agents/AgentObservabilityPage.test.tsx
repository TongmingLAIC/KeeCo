import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import {
  ApiError,
  type WorkflowEffectJournalView,
  type WorkflowExecutionView
} from '@keeco/shared/api';

const uploaded = vi.hoisted(() => vi.fn());

const sessionRuns = vi.hoisted(() => ({ items: [] as Array<Record<string, unknown>> }));
vi.mock('./useSessionMonitorRuns', () => ({
  useSessionMonitorRuns: () => ({
    items: sessionRuns.items,
    hasNextPage: false,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  })
}));
vi.mock('@keeco/plugins/authoring/client/hooks/agentLifecycle', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/authoring/client/hooks/agentLifecycle')>()),
  useWorkflows: () => ({ data: [{ id: 'flow-named', name: '合同审查流程' }] })
}));
vi.mock('@keeco/shared/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/auth')>()),
  useCan: () => true
}));
vi.mock('@keeco/shared/hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/hooks')>()),
  useUsers: () => ({ data: [] })
}));
const refetch = vi.fn();
const fetchNextPage = vi.fn();
let nextPageError = false;

const resolveUnknownEffect = vi.fn();
const refreshCandidate = vi.fn();
const refreshObservation = vi.fn();
const journal = vi.hoisted(() => ({
  effects: [
    {
      id: 'effect-1',
      nodeRunId: 'node-run-1',
      class: 'external_write',
      status: 'unknown',
      requestDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      attemptNumber: 2,
      failureCode: 'provider_response_lost',
      version: 4,
      createdAt: '2026-07-29T00:00:00Z',
      updatedAt: '2026-07-29T00:01:00Z'
    }
  ] as WorkflowEffectJournalView[]
}));
const observation = vi.hoisted(() => ({
  nodeRuns: [] as Array<{
    id: string;
    nodeId: string;
    nodeKind: string;
    pathId: string;
    status: string;
    attemptNumber: number;
    iteration?: number;
    failureCode?: string;
    childFailureCode?: string;
    version: number;
  }>
}));
let queryError: Error | null = null;
let executions: WorkflowExecutionView[] = [
  {
    id: 'exec-failed-1',
    tenantId: 'tenant-1',
    deliveryId: 'delivery-1',
    runtimeRevisionId: 'runtime-version-1',
    runtimeRevisionDigest:
      'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    workflowPlanDigest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    rootExecutionId: 'exec-failed-1',
    depth: 0,
    status: 'failed',
    deadline: '2026-07-29T01:00:00Z',
    failureCode: 'model_provider_timeout',
    version: 1,
    createdAt: '2026-07-29T00:00:00Z',
    updatedAt: '2026-07-29T00:01:00Z'
  }
];

vi.mock('./useManagedWorkflowRuns', () => ({
  uploadReceipt: uploaded,
  useSavedAttestation: () => ({
    data: {
      resolution: {
        outcome: 'confirmed_applied',
        reason: '已核验',
        createdAt: '2026-07-29T00:02:00Z',
        receiptRef: 'agent-attachment:receipt-file'
      }
    }
  }),
  useManagedWorkflowPages: () => ({
    items: executions,
    hasNextPage: true,
    isFetchNextPageError: nextPageError,
    isFetchingNextPage: false,
    fetchNextPage,
    isLoading: false,
    error: queryError,
    refetch
  }),
  useManagedWorkflowObservation: () => ({
    refetch: refreshObservation,
    data: {
      execution: executions[0],
      effects: journal.effects,
      nodeRuns: observation.nodeRuns
    },
    isLoading: false,
    error: null
  }),
  useAttestationCandidate: (_executionId: string | undefined, effectId?: string) => ({
    refetch: refreshCandidate,
    data: effectId
      ? {
          effectId,
          effectKey: 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
          status: 'unknown',
          version: 4,
          fenceToken: 7,
          requestDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
          providerRef: 'plugin/tool@revision-9',
          attemptNumber: 2,
          failureCode: 'provider_response_lost'
        }
      : undefined,
    isLoading: false,
    isFetching: false,
    error: null
  }),
  useRecordAttestation: () => ({
    mutateAsync: resolveUnknownEffect,
    isPending: false
  })
}));

import AgentObservabilityPage from './AgentObservabilityPage';

describe('AgentObservabilityPage', () => {
  beforeEach(() => {
    uploaded.mockResolvedValue({
      id: 'receipt-file',
      name: '回执.txt',
      contentDigest: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
    });
    queryError = null;
    journal.effects = [
      {
        id: 'effect-1',
        nodeRunId: 'node-run-1',
        class: 'external_write',
        status: 'unknown',
        requestDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        attemptNumber: 2,
        failureCode: 'provider_response_lost',
        version: 4,
        createdAt: '2026-07-29T00:00:00Z',
        updatedAt: '2026-07-29T00:01:00Z'
      }
    ];
    observation.nodeRuns = [];
    sessionRuns.items = [];
    refetch.mockReset();
    fetchNextPage.mockReset();
    nextPageError = false;
    resolveUnknownEffect.mockReset();
    resolveUnknownEffect.mockResolvedValue({
      created: true,
      effect: { effectKey: 'effect-1', providerRef: 'plugin/tool@revision-9' },
      resolution: {
        outcome: 'confirmed_applied',
        reason: '已核验',
        createdAt: '2026-07-29T00:02:00Z',
        receiptRef: 'agent-attachment:receipt-file'
      }
    });
    executions = [
      {
        id: 'exec-failed-1',
        tenantId: 'tenant-1',
        deliveryId: 'delivery-1',
        runtimeRevisionId: 'runtime-version-1',
        runtimeRevisionDigest:
          'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        workflowPlanDigest:
          'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        rootExecutionId: 'exec-failed-1',
        depth: 0,
        status: 'failed',
        deadline: '2026-07-29T01:00:00Z',
        failureCode: 'model_provider_timeout',
        version: 1,
        createdAt: '2026-07-29T00:00:00Z',
        updatedAt: '2026-07-29T00:01:00Z'
      }
    ];
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: String(query).includes('min-width'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('presents workflow failures without treating them as agent conversation history', () => {
    render(
      <MemoryRouter initialEntries={['/tenant/agent/observability?tid=tenant-1']}>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );

    const row = screen.getByText('exec-failed-1').closest('tr');
    expect(row?.textContent).toContain('失败');
    expect(row?.textContent).toContain('模型调用超时');
    expect(row?.textContent).toContain('runtime-version-1');
    expect(screen.getByText('exec-failed-1')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'exec-failed-1' }).getAttribute('href')).toContain(
      'execution=exec-failed-1'
    );
    expect(screen.getByRole('tab', { name: '全部运行' })).toBeTruthy();
    expect(
      screen.queryByText(/Execution|RuntimeRevision|dead_letter|model_provider_timeout|Trace/)
    ).toBeNull();
  });

  it('shows the workflow execution deadline in its run info details', () => {
    render(
      <MemoryRouter
        initialEntries={['/tenant/agent/observability?tid=tenant-1&execution=exec-failed-1']}
      >
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    // Deadline is a real execution field the API returns; the run info panel
    // must not drop it, so a stalled execution's time limit stays visible.
    fireEvent.click(screen.getByRole('button', { name: '状态与标识' }));
    expect(screen.getByText('截止时间')).toBeTruthy();
    expect(
      document.querySelector('time[datetime="2026-07-29T01:00:00Z"], [data-deadline]')
    ).not.toBeNull();
  });

  it('names the workflow failure reason without appending the raw failure code', () => {
    render(
      <MemoryRouter
        initialEntries={['/tenant/agent/observability?tid=tenant-1&execution=exec-failed-1']}
      >
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: '状态与标识' }));
    expect(screen.getByText('模型调用超时')).toBeTruthy();
    expect(screen.queryByText(/model_provider_timeout/)).toBeNull();
  });

  it('names which loop iteration each node run belongs to', () => {
    observation.nodeRuns = [
      {
        id: 'run-loop',
        nodeId: 'loop-body',
        nodeKind: 'ModelCall',
        pathId: 'path-loop',
        status: 'succeeded',
        attemptNumber: 1,
        iteration: 2,
        version: 1
      }
    ];
    render(
      <MemoryRouter
        initialEntries={['/tenant/agent/observability?tid=tenant-1&execution=exec-failed-1']}
      >
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    // A looped node repeats its run under the same name; without the iteration a
    // third pass reads identically to the first. The activity projection carries
    // iterationLabel and the evidence panel must render it.
    expect(screen.getByText(/第 3 轮/)).toBeTruthy();
  });

  it('keeps the retry count and loop iteration in the trace panel', () => {
    observation.nodeRuns = [
      {
        id: 'run-loop',
        nodeId: 'loop-body',
        nodeKind: 'ModelCall',
        pathId: 'path-loop',
        status: 'succeeded',
        attemptNumber: 3,
        iteration: 2,
        version: 1
      }
    ];
    // The side trace panel is a second consumer of the same activity projection
    // as the evidence panel; make it visible by reporting a wide layout.
    vi.stubGlobal(
      'ResizeObserver',
      class WideResizeObserver {
        observe() {
          this.callback([{ contentRect: { width: 1200 } } as ResizeObserverEntry], this);
        }
        unobserve() {}
        disconnect() {}
        constructor(private callback: ResizeObserverCallback) {}
      }
    );
    render(
      <MemoryRouter initialEntries={['/tenant/agent/observability?tid=tenant-1']}>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    const trace = screen.getByRole('list', { name: '工作流执行节点' });
    expect(trace.textContent).toContain('第 3 轮');
    expect(trace.textContent).toContain('第 3 次尝试');
  });

  it('names a child execution failure in the evidence and trace panels', () => {
    observation.nodeRuns = [
      {
        id: 'run-child',
        nodeId: 'child-call',
        nodeKind: 'SubWorkflow',
        pathId: 'path-child',
        status: 'failed',
        attemptNumber: 1,
        childFailureCode: 'model_provider_timeout',
        version: 1
      }
    ];
    vi.stubGlobal(
      'ResizeObserver',
      class WideResizeObserver {
        observe() {
          this.callback([{ contentRect: { width: 1200 } } as ResizeObserverEntry], this);
        }
        unobserve() {}
        disconnect() {}
        constructor(private callback: ResizeObserverCallback) {}
      }
    );
    render(
      <MemoryRouter initialEntries={['/tenant/agent/observability?tid=tenant-1']}>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    // A sub-workflow node reports the failure of its child execution through
    // childFailureCode; the session step list already falls back to it. The
    // evidence and trace panels must name it too instead of reading the node as
    // healthy.
    const trace = screen.getByRole('list', { name: '工作流执行节点' });
    expect(trace.textContent).toContain('模型调用超时');
    expect(screen.getAllByText(/模型调用超时/).length).toBeGreaterThan(1);
  });

  it('shows the attestation recorder in a node-matched effect step, not just the standalone one', () => {
    // An attested effect attached to a node run renders in the node-mapped step;
    // the same attestation shown for a node-less effect includes a 记录 field with
    // who recorded it and when. Both branches must surface it.
    observation.nodeRuns = [
      {
        id: 'node-run-1',
        nodeId: 'write-node',
        nodeKind: 'PluginCall',
        pathId: 'path-write',
        status: 'succeeded',
        attemptNumber: 1,
        version: 1
      }
    ];
    journal.effects = [
      {
        id: 'effect-attested',
        nodeRunId: 'node-run-1',
        class: 'external_write',
        status: 'succeeded',
        requestDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        attemptNumber: 1,
        version: 4,
        createdAt: '2026-07-29T00:00:00Z',
        updatedAt: '2026-07-29T00:01:00Z',
        attestation: {
          outcome: 'confirmed_applied',
          reason: '供应商审计日志确认生效',
          receiptRef: 'agent-attachment:receipt-file',
          decidedBy: 'reviewer-1',
          decidedAt: '2026-07-29T00:02:00Z'
        }
      }
    ];
    render(
      <MemoryRouter
        initialEntries={['/tenant/agent/observability?tid=tenant-1&execution=exec-failed-1']}
      >
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    expect(screen.getByText('核验结论')).toBeTruthy();
    expect(screen.getByText('依据')).toBeTruthy();
    expect(screen.getByText('记录')).toBeTruthy();
    expect(document.body.textContent).toContain('reviewer-1');
  });

  it('distinguishes a retry-safe effect from an unverifiable external one in the evidence panel', () => {
    // Production only journals non-`none` side effects, with class `idempotent`
    // or `external-unknown`. Labelling every effect `外部操作` reads a retry-safe
    // write the same as an unverifiable external one; the debug page and session
    // step list keep them apart.
    observation.nodeRuns = [];
    journal.effects = [
      {
        id: 'effect-idempotent',
        nodeRunId: 'run-1',
        class: 'idempotent',
        status: 'succeeded',
        requestDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        attemptNumber: 1,
        version: 1,
        createdAt: '2026-07-29T00:00:00Z',
        updatedAt: '2026-07-29T00:00:00Z'
      },
      {
        id: 'effect-external',
        nodeRunId: 'run-2',
        class: 'external-unknown',
        status: 'succeeded',
        requestDigest: 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        attemptNumber: 1,
        version: 1,
        createdAt: '2026-07-29T00:01:00Z',
        updatedAt: '2026-07-29T00:01:00Z'
      }
    ];
    render(
      <MemoryRouter
        initialEntries={['/tenant/agent/observability?tid=tenant-1&execution=exec-failed-1']}
      >
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    const text = document.body.textContent ?? '';
    expect(text).toContain('可重复写入');
    expect(text).toContain('外部影响');
  });

  it('labels a resolved-but-unattested effect instead of leaking its outcome code', () => {
    // status is `resolved_outcome ?? row.status`, and a resolution
    // (workflow_effect_resolutions) need not carry an attestation, so the
    // standalone step sees status='confirmed_applied' with no attestation. The
    // local label map must still name it instead of printing the raw code.
    observation.nodeRuns = [];
    journal.effects = [
      {
        id: 'effect-resolved',
        nodeRunId: 'run-1',
        class: 'external-unknown',
        status: 'confirmed_applied',
        requestDigest: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        attemptNumber: 1,
        version: 2,
        createdAt: '2026-07-29T00:00:00Z',
        updatedAt: '2026-07-29T00:00:00Z'
      }
    ];
    render(
      <MemoryRouter
        initialEntries={['/tenant/agent/observability?tid=tenant-1&execution=exec-failed-1']}
      >
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    const text = document.body.textContent ?? '';
    expect(text).toContain('已核验发生');
    expect(text).not.toContain('confirmed_applied');
  });

  it('distinguishes my pending action from another approver and links to the existing debug execution', () => {
    executions = [
      {
        ...executions[0]!,
        id: 'my-wait',
        status: 'running',
        failureCode: '',
        workflowId: 'flow',
        runtimeAuthority: 'debug',
        attention: { approvals: 1, questions: 0, actionable: 1 }
      },
      {
        ...executions[0]!,
        id: 'their-wait',
        status: 'running',
        failureCode: '',
        attention: { approvals: 1, questions: 0, actionable: 0 }
      }
    ];
    render(
      <MemoryRouter>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    expect(screen.getByText('their-wait').closest('tr')?.textContent).toContain('等待他人');
    expect(screen.getByText('flow').closest('tr')?.textContent).toContain('等待授权');
    expect(screen.queryByRole('link', { name: '继续调试' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'flow' }));
    expect(screen.getByRole('link', { name: '继续调试' }).getAttribute('href')).toBe(
      '/tenant/workflow?id=flow&view=debug&execution=my-wait'
    );
    expect(screen.queryByRole('button', { name: /恢复执行|继续运行/ })).toBeNull();
  });

  it('names workflow runs after the workflow instead of its id', () => {
    executions = [{ ...executions[0]!, workflowId: 'flow-named' }];
    render(
      <MemoryRouter>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: '合同审查流程' })).toBeTruthy();
    expect(screen.queryByText('flow-named')).toBeNull();
  });

  it('names a conversation-triggered workflow run in Chinese', () => {
    executions = [{ ...executions[0]!, workflowId: 'flow', triggerKind: 'conversation' }];
    render(
      <MemoryRouter>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    expect(screen.getByText('对话触发')).toBeTruthy();
    expect(screen.queryByText('conversation')).toBeNull();
  });

  it('names an agent-call-triggered workflow run instead of leaking its camelCase code', () => {
    executions = [{ ...executions[0]!, workflowId: 'flow', triggerKind: 'agentCall' }];
    render(
      <MemoryRouter>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    expect(screen.getByText('会话调用')).toBeTruthy();
    expect(screen.queryByText('agentCall')).toBeNull();
  });

  it('names a failed session run reason in the list instead of dropping its failure code', () => {
    // A failed workflow row surfaces its failure title through workflowFailurePresentation;
    // a failed session row must name the same reason, not fall through to 未记录.
    executions = [];
    sessionRuns.items = [
      {
        id: 'run-failed',
        sessionId: 'session-1',
        title: '失败的会话',
        status: 'failed',
        createdAt: '2026-07-29T00:00:00Z',
        updatedAt: '2026-07-29T00:01:00Z',
        runtimeRevisionId: 'revision-1',
        failureCode: 'model_provider_timeout',
        awaitsAnswer: false,
        awaitsApproval: false,
        sessionRound: 1
      }
    ];
    render(
      <MemoryRouter>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    expect(screen.getByText('失败的会话')).toBeTruthy();
    expect(document.body.textContent).toContain('模型调用超时');
    expect(document.body.textContent).not.toContain('未记录');
  });

  it('does not report zero pending decisions when the current execution has no attention projection', () => {
    executions = [{ ...executions[0]!, status: 'running', failureCode: '' }];
    render(
      <MemoryRouter>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    expect(screen.getByText('待确认')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '继续调试' })).toBeNull();
  });

  it('offers a retry when the overview cannot be refreshed', () => {
    queryError = new Error('offline');
    render(
      <MemoryRouter initialEntries={['/tenant/agent/observability?tid=tenant-1']}>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );

    expect(screen.getByText(/工作流运行读取失败/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('keeps loaded records when a later page fails and retries that page', () => {
    queryError = new Error('offline');
    nextPageError = true;
    render(
      <MemoryRouter>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    expect(screen.getByText('exec-failed-1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    expect(fetchNextPage).toHaveBeenCalledOnce();
    expect(refetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    expect(fetchNextPage).toHaveBeenCalledTimes(2);
  });

  it('records a final unknown-effect attestation without offering retry or requeue', async () => {
    executions = [
      {
        ...executions[0],
        id: 'exec-unknown-effect',
        failureCode: 'effect_outcome_unknown'
      }
    ];
    render(
      <MemoryRouter initialEntries={['/tenant/agent/observability?tid=tenant-1']}>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('link', { name: 'exec-unknown-effect' }));
    fireEvent.click(await screen.findByRole('button', { name: '核验结果' }));
    expect(await screen.findByText('plugin/tool@revision-9')).toBeTruthy();
    expect(screen.getByText('提交仅保存本次核验记录，不重放写入或继续运行。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /重试|重新排队|恢复执行|继续运行/ })).toBeNull();

    expect(
      (screen.getByRole('button', { name: /提交核验结果$/ }) as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.mouseDown(screen.getByLabelText('核验结论'));
    fireEvent.click(
      await screen.findByText('已确认生效', { selector: '.ant-select-item-option-content' })
    );
    const receipt = new File(['供应商真实回执'], '回执.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText('外部回执文件'), { target: { files: [receipt] } });
    await screen.findByText('回执.txt');
    expect(uploaded).toHaveBeenCalledWith(receipt, expect.any(String));
    fireEvent.change(screen.getByLabelText('核验依据'), {
      target: { value: '已通过供应商审计日志确认生效。' }
    });
    await waitFor(() =>
      expect((screen.getByLabelText('外部回执文件') as HTMLInputElement).disabled).toBe(false)
    );
    resolveUnknownEffect.mockRejectedValueOnce(new ApiError(409, 'changed'));
    fireEvent.click(screen.getByRole('button', { name: /提交核验结果$/ }));
    const reload = await screen.findByRole('button', { name: '重新读取证据' });
    expect(screen.queryByRole('button', { name: /提交核验结果$/ })).toBeNull();
    expect(screen.getByText('保留本次填写；重新读取后核对操作与回执，再提交。')).toBeTruthy();
    expect((screen.getByLabelText('核验依据') as HTMLTextAreaElement).value).toBe(
      '已通过供应商审计日志确认生效。'
    );
    expect(screen.getByText(/回执\.txt/)).toBeTruthy();
    refreshObservation.mockResolvedValue({
      data: { effects: [{ id: 'effect-1', status: 'unknown' }] }
    });
    refreshCandidate.mockResolvedValue({ data: { effectId: 'effect-1' } });
    fireEvent.click(reload);
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: /提交核验结果$/ }) as HTMLButtonElement).disabled
      ).toBe(false)
    );
    fireEvent.click(screen.getByRole('button', { name: /提交核验结果$/ }));

    await waitFor(() => expect(resolveUnknownEffect).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('核验结果已保存')).toBeTruthy();
    expect(screen.getByText('已记录结论和回执。本次核验不会重放操作或继续运行。')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '继续调试' })).toBeNull();
    expect(screen.queryByRole('button', { name: /继续运行|恢复执行/ })).toBeNull();
    expect(resolveUnknownEffect).toHaveBeenCalledWith({
      executionId: 'exec-unknown-effect',
      body: {
        effectKey: 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        resolutionKey: expect.stringMatching(/^effect-resolution:/),
        outcome: 'confirmed_applied',
        expectedVersion: 4,
        expectedFenceToken: 7,
        expectedRequestDigest:
          'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        expectedProviderRef: 'plugin/tool@revision-9',
        receiptRef: 'agent-attachment:receipt-file',
        receiptDigest: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        reason: '已通过供应商审计日志确认生效。'
      }
    });
    expect(screen.getByText('失败')).toBeTruthy();
  });

  it('keeps a cancel request distinct from a cancelled receipt', () => {
    executions = [
      {
        ...executions[0]!,
        id: 'cancel-open',
        status: 'cancelling',
        failureCode: '',
        cancelRequestedAt: '2026-07-29T00:00:30Z'
      },
      {
        ...executions[0]!,
        id: 'cancel-done',
        status: 'cancelled',
        failureCode: '',
        cancelRequestedAt: '2026-07-29T00:00:30Z'
      }
    ];
    render(
      <MemoryRouter>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    const pending = screen.getByText('cancel-open').closest('tr');
    const done = screen.getByText('cancel-done').closest('tr');
    expect(pending?.textContent).toContain('取消中');
    expect(pending?.textContent).toContain('已发送取消请求');
    expect(pending?.textContent).toContain('等待停止确认');
    expect(pending?.textContent).not.toContain('已取消');
    expect(done?.textContent).toContain('已取消');
    expect(done?.textContent).not.toContain('等待停止确认');
  });

  it('filters a run with a pending cancellation by the displayed state', () => {
    executions = [
      {
        ...executions[0]!,
        id: 'awaiting-stop',
        status: 'running',
        failureCode: '',
        cancelRequestedAt: '2026-07-29T00:00:30Z'
      }
    ];
    render(
      <MemoryRouter initialEntries={['/tenant/agent/observability?tid=tenant-1&status=cancelling']}>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    expect(screen.getByText('awaiting-stop').closest('tr')?.textContent).toContain('取消中');
  });

  it('requires an explicit operation when several results are unverified', async () => {
    journal.effects = [
      { ...journal.effects[0]!, id: 'effect-1', attemptNumber: 1 },
      { ...journal.effects[0]!, id: 'effect-2', nodeRunId: 'node-run-2', attemptNumber: 2 }
    ];
    executions = [{ ...executions[0]!, id: 'exec-two', failureCode: 'effect_outcome_unknown' }];
    render(
      <MemoryRouter initialEntries={['/tenant/agent/observability?tid=tenant-1']}>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('link', { name: 'exec-two' }));
    fireEvent.click(await screen.findByRole('button', { name: '核验结果' }));
    expect(await screen.findByText('请选择待核验操作')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: /提交核验结果$/ }) as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.mouseDown(screen.getByLabelText('待核验操作'));
    expect(await screen.findByText('effect-1 · 第 1 次尝试')).toBeTruthy();
    expect(screen.getByText('effect-2 · 第 2 次尝试')).toBeTruthy();
    fireEvent.click(screen.getByText('effect-2 · 第 2 次尝试'));
    expect(await screen.findByText('plugin/tool@revision-9')).toBeTruthy();
    expect(screen.getByText('切换操作后重新填写结论、回执与依据。')).toBeTruthy();
  });

  it('names a settled external effect by its outcome instead of the raw call status', async () => {
    journal.effects = [
      {
        ...journal.effects[0]!,
        id: 'effect-1',
        status: 'succeeded',
        failureCode: undefined
      }
    ];
    executions = [{ ...executions[0]!, id: 'exec-settled-effect', failureCode: '' }];
    render(
      <MemoryRouter initialEntries={['/tenant/agent/observability?tid=tenant-1']}>
        <App>
          <AgentObservabilityPage />
        </App>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('link', { name: 'exec-settled-effect' }));
    expect(await screen.findByText('已执行')).toBeTruthy();
    expect(screen.queryByText('succeeded')).toBeNull();
  });
});
