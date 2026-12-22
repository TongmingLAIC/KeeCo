import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api';
import { createCatalogNode } from '../model/agentDraftFactory';
import { DebugDrawer } from './DebugDrawer';

const compileRevision = vi.fn();
const triggerExecution = vi.fn();
const cancelExecution = vi.fn();
const runtimeExecution = vi.fn();
const runtimeObservation = vi.fn();
const runtimeResult = vi.fn();
const refetchRuntimeExecution = vi.fn().mockResolvedValue(undefined);
const refetchRuntimeObservation = vi.fn().mockResolvedValue(undefined);
const decideHumanTask = vi.fn().mockResolvedValue(undefined);
const signalExecution = vi.fn().mockResolvedValue(undefined);
const answerQuestion = vi.fn().mockResolvedValue(undefined);

const requestSchemas = [
  {
    name: 'Request',
    schema: {
      type: 'object' as const,
      nullable: false,
      format: '' as const,
      enum: [],
      properties: [
        {
          name: 'question',
          schema: {
            type: 'string' as const,
            description: '用户问题',
            nullable: false,
            format: '' as const,
            enum: [],
            properties: [],
            required: []
          }
        }
      ],
      required: ['question']
    }
  }
];

const modelWorkflowNodes = [
  createCatalogNode('Start', 'start'),
  createCatalogNode('ModelCall', 'model'),
  createCatalogNode('End', 'end')
];

function prepareDebugAdmission(suffix: string) {
  const onCreateSnapshot = vi.fn().mockResolvedValue({
    id: `snapshot-${suffix}`,
    workflowId: 'workflow-1',
    purpose: 'debug',
    behaviorDigest: `sha256:${'a'.repeat(64)}`,
    viewDigest: `sha256:${'b'.repeat(64)}`
  });
  compileRevision.mockResolvedValue({
    id: `debug-runtime-${suffix}`,
    workflowId: 'workflow-1',
    workflowAuthoringSnapshotId: `snapshot-${suffix}`,
    behaviorDigest: `sha256:${'a'.repeat(64)}`,
    revisionDigest: `sha256:${'c'.repeat(64)}`,
    workflowPlanDigest: `sha256:${'d'.repeat(64)}`,
    triggers: [{ triggerId: 'manual-entry', kind: 'manual' }],
    expiresAt: '2099-07-31T12:00:00Z'
  });
  triggerExecution.mockResolvedValue({
    executionId: `execution-${suffix}`,
    workflowDebugRuntimeRevisionId: `debug-runtime-${suffix}`,
    runtimeRevisionDigest: `sha256:${'c'.repeat(64)}`,
    workflowPlanDigest: `sha256:${'d'.repeat(64)}`,
    created: true
  });
  return onCreateSnapshot;
}

function prepareSucceededRuntime(answer = '工作流给出的最终回复') {
  runtimeExecution.mockImplementation((executionId?: string) => ({
    data: executionId
      ? {
          id: executionId,
          sessionId: 'runtime-session-1',
          status: 'succeeded',
          version: 2,
          createdAt: '2026-07-30T12:00:00.000Z',
          updatedAt: '2026-07-30T12:00:00.420Z',
          failureCode: ''
        }
      : undefined
  }));
  runtimeObservation.mockImplementation((executionId?: string) => ({
    data: executionId
      ? {
          summary: {
            nodeCount: 3,
            runningCount: 0,
            waitingCount: 0,
            failedCount: 0,
            retryCount: 0,
            checkpointCount: 0,
            effectCount: 0,
            selectedPathIds: [],
            unifiedStatus: 'succeeded'
          },
          nodeRuns: modelWorkflowNodes.map((node, index) => ({
            id: `run-${node.id}`,
            nodeId: node.id,
            nodeKind: node.kind,
            pathId: `path-${node.id}`,
            iteration: 0,
            status: 'succeeded',
            attemptNumber: 1,
            startedAt: `2026-07-30T12:00:00.0${index + 1}0Z`,
            completedAt: `2026-07-30T12:00:00.0${index + 2}0Z`,
            version: 2
          })),
          tokens: [],
          nodeIO: [],
          overlay: [],
          waits: [],
          humanTasks: []
        }
      : undefined
  }));
  runtimeResult.mockImplementation((executionId?: string) => ({
    data: executionId
      ? {
          executionId,
          outputs: [
            {
              nodeId: 'end',
              nodeKind: 'End',
              payload: { response: { text: answer } }
            }
          ]
        }
      : undefined
  }));
}

function prepareFailedRuntime(failureCode: string) {
  runtimeExecution.mockImplementation((executionId?: string) => ({
    data: executionId
      ? {
          id: executionId,
          sessionId: 'runtime-session-1',
          status: 'failed',
          version: 2,
          createdAt: '2026-07-30T12:00:00.000Z',
          updatedAt: '2026-07-30T12:00:00.420Z',
          failureCode
        }
      : undefined
  }));
  runtimeObservation.mockImplementation((executionId?: string) => ({
    data: executionId
      ? {
          execution: { id: executionId, status: 'failed' },
          summary: {
            nodeCount: 3,
            runningCount: 0,
            waitingCount: 0,
            failedCount: 1,
            retryCount: 0,
            checkpointCount: 0,
            effectCount: 0,
            selectedPathIds: [],
            unifiedStatus: 'failed'
          },
          nodeRuns: [
            {
              id: 'run-model',
              nodeId: 'model',
              nodeKind: 'ModelCall',
              pathId: 'path-model',
              status: 'failed',
              attemptNumber: 1,
              failureCode,
              startedAt: '2026-07-30T12:00:00.010Z',
              completedAt: '2026-07-30T12:00:00.020Z',
              version: 2
            }
          ],
          tokens: [],
          nodeIO: [],
          overlay: [],
          waits: [],
          humanTasks: []
        }
      : undefined
  }));
  runtimeResult.mockImplementation(() => ({ data: undefined }));
}

function prepareWaitingRuntime(status = 'waiting') {
  runtimeExecution.mockImplementation((executionId?: string) => ({
    data: executionId
      ? {
          id: executionId,
          status,
          version: 2,
          createdAt: '2026-07-30T12:00:00.000Z',
          updatedAt: '2026-07-30T12:00:00.420Z',
          failureCode: ''
        }
      : undefined
  }));
  runtimeObservation.mockImplementation((executionId?: string) => ({
    data: executionId
      ? {
          summary: {
            nodeCount: 3,
            runningCount: 0,
            waitingCount: 1,
            failedCount: 0,
            retryCount: 0,
            checkpointCount: 1,
            effectCount: 0,
            selectedPathIds: [],
            unifiedStatus: 'waiting'
          },
          nodeRuns: [],
          tokens: [],
          nodeIO: [],
          overlay: [],
          waits: [],
          humanTasks: [
            {
              id: 'human-task-1',
              executionId,
              nodeRunId: 'run-approval',
              pathId: 'path-approval',
              policyRef: 'policy://tenant/default',
              approverUserIds: ['user-1'],
              approvalMode: 'any',
              decisionCount: 0,
              status: 'pending',
              hasDecision: false,
              decidedBy: '',
              deadline: '2099-07-31T13:00:00.000Z',
              version: 1,
              createdAt: '2026-07-30T12:00:00.400Z',
              updatedAt: '2026-07-30T12:00:00.420Z'
            }
          ]
        }
      : undefined
  }));
}

vi.mock('@keeco/shared/hooks', () => ({
  useCompileWorkflowDebugRuntimeRevision: () => ({
    isPending: false,
    mutateAsync: compileRevision
  }),
  useTriggerWorkflowDebugRuntimeExecution: () => ({
    isPending: false,
    mutateAsync: triggerExecution
  }),
  useCancelRuntimeExecution: () => ({
    isPending: false,
    mutateAsync: cancelExecution
  }),
  useRuntimeExecution: (executionId?: string) => ({
    data: undefined,
    isError: false,
    isFetching: false,
    refetch: refetchRuntimeExecution,
    ...(runtimeExecution(executionId) ?? {})
  }),
  useRuntimeExecutionObservation: (executionId?: string) => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: refetchRuntimeObservation,
    ...(runtimeObservation(executionId) ?? {})
  }),
  useRuntimeExecutionResult: (executionId?: string) => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    ...(runtimeResult(executionId) ?? {})
  }),
  useDecideRuntimeHumanTask: () => ({
    isPending: false,
    mutateAsync: decideHumanTask
  }),
  useSignalRuntimeExecution: () => ({
    isPending: false,
    mutateAsync: signalExecution
  }),
  useAnswerRuntimeWorkflowQuestion: () => ({
    isPending: false,
    mutateAsync: answerQuestion
  })
}));
vi.mock('@keeco/plugins/sessions/client/hooks/executions', () => ({
  useCompileWorkflowDebugRuntimeRevision: () => ({
    isPending: false,
    mutateAsync: compileRevision
  }),
  useTriggerWorkflowDebugRuntimeExecution: () => ({
    isPending: false,
    mutateAsync: triggerExecution
  }),
  useCancelRuntimeExecution: () => ({
    isPending: false,
    mutateAsync: cancelExecution
  }),
  useRuntimeExecution: (executionId?: string) => ({
    data: undefined,
    isError: false,
    isFetching: false,
    refetch: refetchRuntimeExecution,
    ...(runtimeExecution(executionId) ?? {})
  }),
  useRuntimeExecutionObservation: (executionId?: string) => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: refetchRuntimeObservation,
    ...(runtimeObservation(executionId) ?? {})
  }),
  useRuntimeExecutionResult: (executionId?: string) => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    ...(runtimeResult(executionId) ?? {})
  }),
  useDecideRuntimeHumanTask: () => ({
    isPending: false,
    mutateAsync: decideHumanTask
  }),
  useSignalRuntimeExecution: () => ({
    isPending: false,
    mutateAsync: signalExecution
  }),
  useAnswerRuntimeWorkflowQuestion: () => ({
    isPending: false,
    mutateAsync: answerQuestion
  })
}));
vi.mock('@keeco/plugins/authoring/client/hooks/agentLifecycle', () => ({
  useCompileWorkflowDebugRuntimeRevision: () => ({
    isPending: false,
    mutateAsync: compileRevision
  }),
  useTriggerWorkflowDebugRuntimeExecution: () => ({
    isPending: false,
    mutateAsync: triggerExecution
  }),
  useCancelRuntimeExecution: () => ({
    isPending: false,
    mutateAsync: cancelExecution
  }),
  useRuntimeExecution: (executionId?: string) => ({
    data: undefined,
    isError: false,
    isFetching: false,
    refetch: refetchRuntimeExecution,
    ...(runtimeExecution(executionId) ?? {})
  }),
  useRuntimeExecutionObservation: (executionId?: string) => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: refetchRuntimeObservation,
    ...(runtimeObservation(executionId) ?? {})
  }),
  useRuntimeExecutionResult: (executionId?: string) => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    ...(runtimeResult(executionId) ?? {})
  }),
  useDecideRuntimeHumanTask: () => ({
    isPending: false,
    mutateAsync: decideHumanTask
  }),
  useSignalRuntimeExecution: () => ({
    isPending: false,
    mutateAsync: signalExecution
  }),
  useAnswerRuntimeWorkflowQuestion: () => ({
    isPending: false,
    mutateAsync: answerQuestion
  })
}));

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderDebugDrawer(overrides: Partial<React.ComponentProps<typeof DebugDrawer>> = {}) {
  const onClose = vi.fn();
  const props: React.ComponentProps<typeof DebugDrawer> = {
    open: true,
    presentation: 'panel',
    workflowId: 'workflow-1',
    nodes: modelWorkflowNodes,
    entryNodeId: 'start',
    schemas: requestSchemas,
    onClose,
    onCreateSnapshot: vi.fn(),
    ...overrides
  };
  return {
    onClose,
    ...render(
      <AntApp>
        <MemoryRouter>
          <DebugDrawer {...props} />
        </MemoryRouter>
      </AntApp>
    )
  };
}

describe('DebugDrawer', () => {
  it('renders a chat-only panel without event data or runtime detail controls', () => {
    const { onClose } = renderDebugDrawer();

    expect(screen.getByRole('complementary', { name: '调试对话' })).toBeTruthy();
    expect(screen.getByText('发送消息开始调试')).toBeTruthy();
    expect(
      screen.getByRole('textbox', { name: '调试消息' }).closest('[data-agent-composer]')
    ).toBeTruthy();
    expect(screen.queryByText('事件数据')).toBeNull();
    expect(screen.queryByText('执行详情')).toBeNull();
    expect(screen.queryByText('执行路径')).toBeNull();
    expect(screen.queryByText('节点结果')).toBeNull();
    expect(screen.queryByRole('button', { name: '开始试运行' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '关闭调试对话' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('uses the same upward-arrow send affordance as AgentPage', () => {
    renderDebugDrawer();
    const button = screen.getByRole('button', { name: '发送消息' });

    expect(button.classList.contains('agent-home-send')).toBe(true);
    expect(button.closest('[data-agent-composer]')).toBeTruthy();
    expect(button.querySelector('.lucide-arrow-up')).toBeTruthy();
    expect(button.querySelector('.lucide-send')).toBeNull();
  });

  it('renders the returned Markdown table without treating raw HTML as executable content', async () => {
    const onCreateSnapshot = prepareDebugAdmission('markdown');
    onCreateSnapshot.mockResolvedValue({
      id: 'snapshot-markdown',
      candidateId: 'selected-plugin-candidate'
    });
    prepareSucceededRuntime(
      '| 算式 | 结果 |\n|---|---|\n| 23 × 29 | 667 |\n\n<script>alert(1)</script>'
    );
    const { container } = renderDebugDrawer({ onCreateSnapshot });
    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '计算 23 乘 29' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    expect(await screen.findByRole('cell', { name: '667' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '算式' })).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
    expect(compileRevision).toHaveBeenCalledWith({
      workflowId: 'workflow-1',
      workflowAuthoringSnapshotId: 'snapshot-markdown',
      body: { environmentId: 'debug', candidateId: 'selected-plugin-candidate' }
    });
  });

  it('runs the real workflow, shows only the final reply and reports runtime state to the canvas', async () => {
    const onCreateSnapshot = prepareDebugAdmission('conversation');
    const onRuntimeSnapshotChange = vi.fn();
    prepareSucceededRuntime();
    renderDebugDrawer({ onCreateSnapshot, onRuntimeSnapshotChange });

    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '你好，介绍一下这个流程' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(await screen.findByText('工作流给出的最终回复')).toBeTruthy();
    expect(screen.getByRole('link', { name: '查看会话' }).getAttribute('href')).toBe(
      '/session/runtime-session-1'
    );
    expect(triggerExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ payload: { question: '你好，介绍一下这个流程' } })
      })
    );
    expect(screen.queryByText(/本轮执行/)).toBeNull();
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull();
    await waitFor(() =>
      expect(onRuntimeSnapshotChange).toHaveBeenCalledWith(
        expect.objectContaining({ executionId: 'execution-conversation' })
      )
    );
    await waitFor(() => expect(refetchRuntimeObservation).toHaveBeenCalledTimes(1));
  });

  it('keeps active execution controls in the composer and cancels the real run', async () => {
    const onCreateSnapshot = prepareDebugAdmission('running');
    runtimeExecution.mockImplementation((executionId?: string) => ({
      data: executionId
        ? {
            id: executionId,
            status: 'running',
            version: 3,
            createdAt: '2026-07-30T12:00:00.000Z',
            updatedAt: '2026-07-30T12:00:00.100Z'
          }
        : undefined
    }));
    renderDebugDrawer({ onCreateSnapshot });

    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '开始执行' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    const stopButton = await screen.findByRole('button', { name: '停止调试' });
    await waitFor(() => expect(stopButton.hasAttribute('disabled')).toBe(false));
    fireEvent.click(stopButton);

    await waitFor(() =>
      expect(cancelExecution).toHaveBeenCalledWith({
        executionId: 'execution-running',
        expectedVersion: 3
      })
    );
  });

  it('turns an internal admission failure into a stage-specific recoverable message', async () => {
    const onCreateSnapshot = prepareDebugAdmission('internal-error');
    triggerExecution.mockRejectedValueOnce(
      new ApiError(500, 'An internal error occurred. [internal_error]', {
        code: 'internal_error'
      })
    );
    renderDebugDrawer({ onCreateSnapshot });

    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '你好' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(await screen.findByText('启动调试执行失败，请稍后重试')).toBeTruthy();
    expect(screen.queryByText(/internal_error|internal error/i)).toBeNull();
    expect(screen.getByRole('status', { name: '平台调试状态' }).textContent).toContain('平台');
    expect(document.querySelector('.agent-workbench-debug-message.is-agent')).toBeNull();
  });

  it('explains orphan dependencies instead of reporting a generic conflict', async () => {
    const onCreateSnapshot = prepareDebugAdmission('orphan-dependency');
    compileRevision.mockRejectedValueOnce(
      new ApiError(409, 'Workflow contains an orphan dependency.', {
        code: 'workflow_debug_orphan_dependency'
      })
    );
    renderDebugDrawer({ onCreateSnapshot });

    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '你好' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(await screen.findByText('工作流存在已删除节点留下的依赖，请保存后重试')).toBeTruthy();
  });

  it('explains unavailable dependency candidates instead of reporting a generic conflict', async () => {
    const onCreateSnapshot = prepareDebugAdmission('missing-candidate');
    compileRevision.mockRejectedValueOnce(
      new ApiError(409, 'Dependency requires a candidate.', {
        code: 'debug_dependency_requires_candidate'
      })
    );
    renderDebugDrawer({ onCreateSnapshot });

    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '你好' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(
      await screen.findByText('工作流依赖版本不可用，请检查子工作流或依赖配置后重试')
    ).toBeTruthy();
  });

  it('explains when a subworkflow has no runtime publication in the debug environment', async () => {
    const onCreateSnapshot = prepareDebugAdmission('subworkflow-runtime-unavailable');
    compileRevision.mockRejectedValueOnce(
      new ApiError(409, 'SubWorkflow runtime publication is unavailable.', {
        code: 'workflow_debug_subworkflow_runtime_unavailable',
        dependencyFailReason: 'runtime_binding_unavailable',
        environmentId: 'debug'
      })
    );
    renderDebugDrawer({ onCreateSnapshot });

    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '你好' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(
      await screen.findByText('子工作流尚未发布到 debug 环境，请先发布对应版本后重试')
    ).toBeTruthy();
  });

  it('keeps the generic message for unknown conflicts', async () => {
    const onCreateSnapshot = prepareDebugAdmission('unknown-conflict');
    compileRevision.mockRejectedValueOnce(
      new ApiError(409, 'Conflict', { code: 'workflow_revision_conflict' })
    );
    renderDebugDrawer({ onCreateSnapshot });

    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '你好' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(await screen.findByText('工作流配置刚刚发生变化，请保存后重试')).toBeTruthy();
  });

  it('shows a safe backend code and diagnostic id for runtime failures', async () => {
    const onCreateSnapshot = prepareDebugAdmission('executor-error');
    triggerExecution.mockRejectedValueOnce(
      new ApiError(
        503,
        'Workflow debug runtime executor is unavailable.',
        { code: 'workflow_debug_runtime_executor_unavailable' },
        { requestId: 'req-debug-123' }
      )
    );
    renderDebugDrawer({ onCreateSnapshot });

    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '你好' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    const status = await screen.findByRole('status', { name: '平台调试状态' });
    await waitFor(() => {
      expect(status.textContent).toContain('运行器暂未就绪，请确认 Runtime Executor 已启动');
      expect(status.textContent).toContain('workflow_debug_runtime_executor_unavailable');
      expect(status.textContent).toContain('req-debug-123');
    });
    expect(document.querySelector('.agent-workbench-debug-message.is-agent')).toBeNull();
  });

  it('names a node failure reason in the this-round execution list', async () => {
    const onCreateSnapshot = prepareDebugAdmission('node-failure');
    prepareFailedRuntime('model_provider_timeout');
    renderDebugDrawer({ onCreateSnapshot });

    fireEvent.change(screen.getByRole('textbox', { name: '调试消息' }), {
      target: { value: '你好' }
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    // The session step list, observability evidence and trace panels all name
    // the failure via workflowFailurePresentation; this debug list must not read
    // a failed node as a bare status label.
    const summary = await screen.findByText('本轮执行');
    const list = summary.closest('details');
    expect(list?.textContent).toContain('模型调用超时');
  });

  it.each(['waiting', 'running'])(
    'shows actual pending actions when execution status is %s',
    async (status) => {
      const onCreateSnapshot = prepareDebugAdmission('approval-wait');
      prepareWaitingRuntime(status);
      renderDebugDrawer({ onCreateSnapshot });

      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'history query' } });
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

      expect(await screen.findByText('本轮调试正在等待，请查看上方待办。')).toBeTruthy();
      expect(screen.queryByText('\u6b63\u5728\u751f\u6210\u2026')).toBeNull();
      expect(screen.getByRole('status', { name: '平台调试状态' }).textContent).toContain('平台');
      expect(document.querySelector('.agent-workbench-debug-message.is-agent')).toBeNull();
      expect(screen.getByText('\u5f85\u4f60\u5904\u7406')).toBeTruthy();
      expect(screen.getByRole('button', { name: '\u901a\u8fc7' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '\u62d2\u7edd' })).toBeTruthy();
    }
  );

  it('allows text input for a plugin-only workflow with a conversational request contract', () => {
    renderDebugDrawer({
      nodes: [
        createCatalogNode('Start', 'start'),
        createCatalogNode('PluginCall', 'ucp-dap-prepare'),
        createCatalogNode('End', 'end')
      ],
      schemas: requestSchemas
    });

    expect(screen.getByText('发送消息开始调试')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '调试消息' }).hasAttribute('disabled')).toBe(false);
  });

  it('does not fall back to an event form for non-conversational workflows', () => {
    renderDebugDrawer({
      nodes: [createCatalogNode('Start', 'start'), createCatalogNode('End', 'end')],
      schemas: [
        {
          name: 'Request',
          schema: {
            type: 'object',
            nullable: false,
            format: '',
            enum: [],
            properties: [
              {
                name: 'orderId',
                schema: {
                  type: 'string',
                  nullable: false,
                  format: '',
                  enum: [],
                  properties: [],
                  required: []
                }
              }
            ],
            required: ['orderId']
          }
        }
      ]
    });

    expect(screen.getByText('当前工作流不支持对话输入')).toBeTruthy();
    expect(
      screen.getByRole('textbox', { name: '调试消息' }).getAttribute('disabled')
    ).not.toBeNull();
    expect(screen.queryByRole('textbox', { name: 'orderId' })).toBeNull();
  });
});
