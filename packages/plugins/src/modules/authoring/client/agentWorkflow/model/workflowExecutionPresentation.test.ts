import { describe, expect, it } from 'vitest';
import {
  buildWorkflowNodeDisplayLabels,
  buildWorkflowNodeRunDisplayLabels,
  buildWorkflowRuntimeSnapshot,
  presentWorkflowDebugNodes,
  terminalWorkflowNodeCount,
  workflowExecutionStatusPresentation,
  workflowFailurePresentation,
  workflowFieldPolicyLabel,
  workflowEffectStatusLabel,
  workflowNodeRuntimePresentation,
  workflowObservationLinkageLabel,
  workflowObservationTimelineDetail,
  workflowObservationTimelineKindLabel,
  workflowRuntimeEdgeKey
} from './workflowExecutionPresentation';

describe('workflow execution presentation', () => {
  it('gives repeated node kinds readable names without exposing internal ids', () => {
    const labels = buildWorkflowNodeDisplayLabels([
      { id: 'start_internal', kind: 'Start' },
      { id: 'model_4f6c', kind: 'ModelCall' },
      { id: 'model_a289', kind: 'ModelCall' },
      { id: 'end_internal', kind: 'End' }
    ]);

    expect([...labels.entries()]).toEqual([
      ['start_internal', '开始'],
      ['model_4f6c', '大模型调用 1'],
      ['model_a289', '大模型调用 2'],
      ['end_internal', '结束']
    ]);
  });

  it('prefers business step names and only numbers duplicate visible names', () => {
    const labels = buildWorkflowNodeDisplayLabels([
      { id: 'model_extract', kind: 'ModelCall', displayName: '提取客户诉求' },
      { id: 'model_draft', kind: 'ModelCall', displayName: '生成答复' },
      { id: 'model_retry', kind: 'ModelCall', displayName: '生成答复' },
      { id: 'model_default', kind: 'ModelCall' }
    ]);

    expect([...labels.entries()]).toEqual([
      ['model_extract', '提取客户诉求'],
      ['model_draft', '生成答复 1'],
      ['model_retry', '生成答复 2'],
      ['model_default', '大模型调用']
    ]);
  });

  it('keeps retries and loop iterations on the same readable runtime node name', () => {
    const labels = buildWorkflowNodeRunDisplayLabels([
      {
        id: 'run-model-a-1',
        nodeId: 'model_a289',
        nodeKind: 'ModelCall',
        displayName: '提取诉求'
      },
      {
        id: 'run-model-a-2',
        nodeId: 'model_a289',
        nodeKind: 'ModelCall',
        displayName: '提取诉求'
      },
      { id: 'run-model-b-1', nodeId: 'model_91cc', nodeKind: 'ModelCall' },
      { id: 'run-review', nodeId: 'approval_internal', nodeKind: 'HumanApproval' }
    ]);

    expect([...labels.byNodeId.entries()]).toEqual([
      ['model_a289', '提取诉求'],
      ['model_91cc', '大模型调用'],
      ['approval_internal', '人工审批']
    ]);
    expect([...labels.byRunId.entries()]).toEqual([
      ['run-model-a-1', '提取诉求'],
      ['run-model-a-2', '提取诉求'],
      ['run-model-b-1', '大模型调用'],
      ['run-review', '人工审批']
    ]);
  });

  it('explains AgentStep evidence failures without exposing hidden technical settings', () => {
    expect(workflowFailurePresentation('agent_evidence_unavailable')).toEqual({
      title: '本次操作无法安全记录',
      guidance: '模型和插件尚未开始调用；请稍后重新试运行。'
    });
    expect(workflowFailurePresentation('agent_turn_limit_exceeded')).toEqual({
      title: '节点运行失败',
      guidance: '根据失败码检查节点配置；需要更多信息时打开执行详情。'
    });
    expect(workflowFailurePresentation('agent_tool_outcome_unknown')).toEqual({
      title: '插件调用结果暂不确定',
      guidance: '为避免重复产生外部影响，系统已停止；请先在执行详情确认结果。'
    });
  });

  it('keeps pending nodes and selects the latest iteration before attempt and version', () => {
    const snapshot = buildWorkflowRuntimeSnapshot({
      executionId: 'execution-1',
      executionStatus: 'running',
      nodeIds: ['start', 'model', 'end'],
      nodeRuns: [
        {
          id: 'run-start',
          nodeId: 'start',
          nodeKind: 'Start',
          pathId: 'path-start',
          iteration: 0,
          status: 'succeeded',
          attemptNumber: 1,
          version: 1
        },
        {
          id: 'run-model-old',
          nodeId: 'model',
          nodeKind: 'ModelCall',
          pathId: 'path-model',
          iteration: 0,
          status: 'failed',
          attemptNumber: 3,
          failureCode: 'OLD_FAILURE',
          version: 9
        },
        {
          id: 'run-model-current',
          nodeId: 'model',
          nodeKind: 'ModelCall',
          pathId: 'path-model',
          iteration: 1,
          status: 'running',
          attemptNumber: 1,
          version: 1
        }
      ],
      tokens: [
        {
          id: 'token-start-model',
          fromNodeId: 'start',
          fromPort: 'success',
          toNodeId: 'model',
          toPort: 'control',
          sourcePathId: 'path-start',
          sourceIteration: 0,
          pathId: 'path-model',
          iteration: 0,
          status: 'consumed',
          version: 2
        },
        {
          id: 'token-model-end',
          fromNodeId: 'model',
          fromPort: 'success',
          toNodeId: 'end',
          toPort: 'control',
          sourcePathId: 'path-model',
          sourceIteration: 1,
          pathId: 'path-end',
          iteration: 0,
          status: 'active',
          version: 1
        },
        {
          id: 'token-model-fallback',
          fromNodeId: 'model',
          fromPort: 'else',
          toNodeId: 'end',
          toPort: 'control',
          sourcePathId: 'path-model',
          sourceIteration: 1,
          pathId: 'path-fallback',
          iteration: 0,
          status: 'skipped',
          version: 1
        }
      ],
      overlay: [
        {
          nodeRunId: 'run-model-old',
          nodeId: 'model',
          pathId: 'path-model',
          iteration: 0,
          status: 'failed',
          attemptNumber: 3,
          latencyMillis: 4_000,
          tokenStatus: 'unavailable',
          costStatus: 'unavailable',
          resourceStatus: 'available'
        },
        {
          nodeRunId: 'run-model-current',
          nodeId: 'model',
          pathId: 'path-model',
          iteration: 1,
          status: 'running',
          attemptNumber: 1,
          latencyMillis: 45,
          tokenStatus: 'available',
          costStatus: 'available',
          resourceStatus: 'available',
          promptTokens: 120,
          completionTokens: 30,
          costMinorUnits: 7,
          cpuUnits: 2,
          memoryMB: 64
        }
      ],
      nodeIO: [
        {
          nodeRunId: 'run-model-current',
          nodeId: 'model',
          inputDigest: `sha256:${'a'.repeat(64)}`,
          outputDigest: `sha256:${'b'.repeat(64)}`,
          redacted: true,
          policy: 'debug-safe-preview'
        }
      ],
      outputs: [
        {
          nodeId: 'model',
          nodeKind: 'End',
          payload: { answer: '真实运行结果' }
        }
      ]
    });

    expect(snapshot.nodes.get('start')).toMatchObject({
      status: 'succeeded',
      attemptNumber: 1
    });
    expect(snapshot.nodes.get('model')).toEqual({
      status: 'running',
      attemptNumber: 1,
      latencyMillis: 45,
      nodeRunId: 'run-model-current',
      pathId: 'path-model',
      iteration: 1,
      usage: {
        promptTokens: 120,
        completionTokens: 30,
        costMinorUnits: 7,
        cpuUnits: 2,
        memoryMB: 64
      },
      io: {
        inputDigest: `sha256:${'a'.repeat(64)}`,
        outputDigest: `sha256:${'b'.repeat(64)}`,
        redacted: true,
        policy: 'debug-safe-preview'
      },
      output: { answer: '真实运行结果' }
    });
    expect(snapshot.nodes.get('end')).toEqual({
      status: 'pending',
      attemptNumber: 0
    });
    expect(
      snapshot.edges?.get(
        workflowRuntimeEdgeKey({
          fromNodeId: 'start',
          fromPort: 'success',
          toNodeId: 'model',
          toPort: 'control'
        })
      )
    ).toMatchObject({
      status: 'consumed',
      traversalCount: 1,
      skippedCount: 0
    });
    expect(
      snapshot.edges?.get(
        workflowRuntimeEdgeKey({
          fromNodeId: 'model',
          fromPort: 'success',
          toNodeId: 'end',
          toPort: 'control'
        })
      )
    ).toMatchObject({
      status: 'active',
      activeCount: 1
    });
    expect(
      snapshot.edges?.get(
        workflowRuntimeEdgeKey({
          fromNodeId: 'model',
          fromPort: 'else',
          toNodeId: 'end',
          toPort: 'control'
        })
      )
    ).toMatchObject({
      status: 'skipped',
      traversalCount: 0,
      skippedCount: 1
    });
    expect(terminalWorkflowNodeCount(snapshot.nodes)).toBe(1);
  });

  it('does not leave untouched nodes looking permanently pending after execution ends', () => {
    const succeeded = buildWorkflowRuntimeSnapshot({
      executionId: 'execution-complete',
      executionStatus: 'succeeded',
      nodeIds: ['start', 'decision', 'approved', 'rejected', 'end'],
      nodeRuns: [
        {
          id: 'run-start',
          nodeId: 'start',
          nodeKind: 'Start',
          pathId: 'path-start',
          status: 'succeeded',
          attemptNumber: 1,
          version: 1
        },
        {
          id: 'run-decision',
          nodeId: 'decision',
          nodeKind: 'Condition',
          pathId: 'path-decision',
          status: 'succeeded',
          attemptNumber: 1,
          version: 1
        },
        {
          id: 'run-approved',
          nodeId: 'approved',
          nodeKind: 'Prompt',
          pathId: 'path-approved',
          status: 'succeeded',
          attemptNumber: 1,
          version: 1
        },
        {
          id: 'run-end',
          nodeId: 'end',
          nodeKind: 'End',
          pathId: 'path-end',
          status: 'succeeded',
          attemptNumber: 1,
          version: 1
        }
      ],
      tokens: [
        {
          id: 'token-rejected',
          fromNodeId: 'decision',
          fromPort: 'rejected',
          toNodeId: 'rejected',
          toPort: 'control',
          sourcePathId: 'path-decision',
          sourceIteration: 0,
          pathId: 'path-rejected',
          iteration: 0,
          status: 'skipped',
          version: 1
        }
      ],
      overlay: []
    });

    expect(succeeded.nodes.get('rejected')).toEqual({
      status: 'skipped',
      attemptNumber: 0
    });
    expect(terminalWorkflowNodeCount(succeeded.nodes)).toBe(5);

    const failed = buildWorkflowRuntimeSnapshot({
      executionId: 'execution-failed',
      executionStatus: 'failed',
      nodeIds: ['start', 'model', 'output', 'end'],
      nodeRuns: [
        {
          id: 'run-start',
          nodeId: 'start',
          nodeKind: 'Start',
          pathId: 'path-start',
          status: 'succeeded',
          attemptNumber: 1,
          version: 1
        },
        {
          id: 'run-model',
          nodeId: 'model',
          nodeKind: 'ModelCall',
          pathId: 'path-model',
          status: 'failed',
          attemptNumber: 1,
          failureCode: 'model_timeout',
          childExecutionId: 'child-execution-1',
          childFailureCode: 'processor_failed',
          version: 1
        }
      ],
      overlay: []
    });

    expect(failed.nodes.get('output')).toEqual({
      status: 'unrecorded',
      attemptNumber: 0
    });
    expect(failed.nodes.get('end')).toEqual({
      status: 'unrecorded',
      attemptNumber: 0
    });
    expect(failed.nodes.get('model')).toMatchObject({
      failureCode: 'model_timeout',
      childExecutionId: 'child-execution-1',
      childFailureCode: 'processor_failed'
    });
    expect(workflowNodeRuntimePresentation('unrecorded')).toMatchObject({
      label: '无节点执行记录',
      tone: 'is-muted'
    });
    expect(terminalWorkflowNodeCount(failed.nodes)).toBe(2);
  });

  it('uses a stable, non-technical fallback for a newly introduced runtime status', () => {
    expect(workflowNodeRuntimePresentation('provider_paused')).toEqual({
      label: '状态更新中',
      color: 'default',
      tone: 'is-pending'
    });
    expect(workflowExecutionStatusPresentation('new_scheduler_state')).toEqual({
      label: '状态更新中',
      color: 'default'
    });
  });

  it('turns observation events and field policies into product language', () => {
    expect(workflowExecutionStatusPresentation('dead_letter').label).toBe('需要人工处理');
    expect(workflowExecutionStatusPresentation('signalled').label).toBe('已收到事件');
    expect(workflowObservationTimelineKindLabel('node_run')).toBe('节点运行');
    expect(workflowObservationTimelineKindLabel('provider_call')).toBe('外部调用');
    expect(workflowObservationTimelineKindLabel('agent_step_evidence')).toBe('运行事件');
    expect(workflowObservationLinkageLabel('child_agent_execution')).toBe('子智能体执行');
    expect(workflowObservationLinkageLabel('parent_agent_execution')).toBe('发起智能体执行');
    expect(workflowObservationTimelineDetail('node_run', 'ModelCall')).toBe('大模型调用');
    expect(workflowObservationTimelineDetail('wait', 'event')).toBe('等待外部事件');
    expect(workflowObservationTimelineDetail('effect', 'non_retriable')).toBe(
      '不可自动重试的外部操作'
    );
    expect(workflowFieldPolicyLabel('digest_only')).toBe('仅显示校验码');
    expect(workflowEffectStatusLabel('succeeded')).toBe('已执行');
    expect(workflowEffectStatusLabel('unknown')).toBe('结果不确定');
    expect(workflowEffectStatusLabel('confirmed_applied')).toBe('已核验发生');
    expect(workflowEffectStatusLabel('custom_future_code')).toBe('custom_future_code');
  });

  it('names an execution-kind timeline row by its real ledger type', () => {
    // Every server-built observation timeline row shares kind:'execution'; only
    // the real event type tells a start from a success or failure.
    expect(workflowObservationTimelineKindLabel('execution', 'run.started')).toBe('开始执行');
    expect(workflowObservationTimelineKindLabel('execution', 'graph.transition')).toBe('推进执行');
    expect(workflowObservationTimelineKindLabel('execution', 'run.succeeded')).toBe('执行成功');
    expect(workflowObservationTimelineKindLabel('execution', 'run.failed')).toBe('执行失败');
    expect(workflowObservationTimelineDetail('execution', undefined, 'run.succeeded')).toBe(
      '本次执行已完成'
    );
    expect(workflowObservationTimelineDetail('execution', undefined, 'run.failed')).toBe(
      '本次执行失败'
    );
  });

  it('names the remaining run-journal events instead of reading them as a fresh start', () => {
    // The run journal also records creation, refusal, rewind, cancellation and
    // a tool-boundary steering event; none may collapse to 已创建本次执行.
    expect(workflowObservationTimelineKindLabel('execution', 'run.created')).toBe('创建执行');
    expect(workflowObservationTimelineDetail('execution', undefined, 'run.created')).toBe(
      '已记录本次执行'
    );
    expect(workflowObservationTimelineKindLabel('execution', 'run.canceled')).toBe('执行取消');
    expect(workflowObservationTimelineDetail('execution', undefined, 'run.canceled')).toBe(
      '本次执行已取消'
    );
    expect(workflowObservationTimelineKindLabel('execution', 'run.refused')).toBe('执行被拒绝');
    expect(workflowObservationTimelineDetail('execution', undefined, 'run.refused')).toBe(
      '本次执行未开始'
    );
    expect(workflowObservationTimelineKindLabel('execution', 'run.rewound')).toBe('回退执行');
    expect(workflowObservationTimelineDetail('execution', undefined, 'run.rewound')).toBe(
      '已回退到保存点'
    );
    expect(workflowObservationTimelineKindLabel('execution', 'input.tool_boundary')).toBe(
      '工具边界输入'
    );
    expect(workflowObservationTimelineDetail('execution', undefined, 'input.tool_boundary')).toBe(
      '已在工具调用边界送达输入'
    );
  });

  it('names call-journal events instead of reading them as a fresh start', () => {
    // The same run journal records call settlement, failure, re-dispatch and an
    // unknown side effect; the timeline must not collapse them to 已创建本次执行.
    expect(workflowObservationTimelineKindLabel('execution', 'call.settled')).toBe('调用结束');
    expect(workflowObservationTimelineDetail('execution', undefined, 'call.settled')).toBe(
      '本次调用已结束'
    );
    expect(workflowObservationTimelineKindLabel('execution', 'call.failed')).toBe('调用失败');
    expect(workflowObservationTimelineDetail('execution', undefined, 'call.failed')).toBe(
      '本次调用失败'
    );
    expect(workflowObservationTimelineKindLabel('execution', 'call.re-dispatched')).toBe(
      '重新派发'
    );
    expect(workflowObservationTimelineDetail('execution', undefined, 'call.re-dispatched')).toBe(
      '已重新派发本次调用'
    );
    expect(workflowObservationTimelineKindLabel('execution', 'call.side-effect-unknown')).toBe(
      '调用结果不确定'
    );
    expect(
      workflowObservationTimelineDetail('execution', undefined, 'call.side-effect-unknown')
    ).toBe('本次调用可能已产生外部影响');
  });

  it('turns runtime failure codes into a concrete reason and next step', () => {
    expect(workflowFailurePresentation('child_workflow_failed')).toEqual({
      title: '子工作流执行失败',
      guidance: '打开执行详情查看子流程中最早失败的节点和失败码。'
    });
    expect(workflowFailurePresentation('child_workflow_runtime_unavailable')).toEqual({
      title: '子工作流不可用',
      guidance: '检查子工作流版本是否已发布到当前运行环境。'
    });
    expect(workflowFailurePresentation('child_workflow_input_unavailable')).toEqual({
      title: '子工作流输入缺失',
      guidance: '检查子工作流节点的输入映射和上游输出。'
    });
    expect(workflowFailurePresentation('child_workflow_admit_rejected')).toEqual({
      title: '子工作流调用失败',
      guidance: '打开执行详情查看子工作流的准入或运行失败原因。'
    });
    expect(workflowFailurePresentation('child_admit_rejected').title).toBe('被调用的智能体不可用');
    expect(workflowFailurePresentation('MODEL_TIMEOUT')).toEqual({
      title: '模型调用超时',
      guidance: '查看耗时最长的节点，优化该步骤的配置。'
    });
    expect(workflowFailurePresentation('plugin_input_invalid')).toEqual({
      title: '插件输入无效',
      guidance: '检查这个节点的输入映射和上游输出。'
    });
    expect(workflowFailurePresentation('plugin_dependency_unavailable')).toEqual({
      title: '插件不可用',
      guidance: '重新选择当前租户已启用的插件、技能或 MCP 服务。'
    });
    expect(workflowFailurePresentation('branch_failed')).toEqual({
      title: '分支执行失败',
      guidance: '展开本次执行中标红的分支节点，先修复最早失败的步骤。'
    });
    expect(workflowFailurePresentation('workflow_effect_outcome_unknown')).toEqual({
      title: '外部调用结果暂不确定',
      guidance: '先打开执行详情确认结果，不要直接重复可能产生外部影响的操作。'
    });
    expect(workflowFailurePresentation('provider_outcome_contract_invalid')).toEqual({
      title: '运行结果未通过校验',
      guidance: '检查节点输入、输出定义；配置无误时打开执行详情并联系管理员。'
    });
    expect(workflowFailurePresentation('new_provider_failure')).toEqual({
      title: '节点运行失败',
      guidance: '根据失败码检查节点配置；需要更多信息时打开执行详情。'
    });
  });

  it('carries each node run retry count into the debug trail', () => {
    const trail = presentWorkflowDebugNodes({
      nodes: [
        { id: 'model', label: '调用模型' },
        { id: 'end', label: '结束' }
      ],
      runs: [
        {
          id: 'run-model',
          nodeId: 'model',
          nodeKind: 'ModelCall',
          pathId: 'path-model',
          status: 'succeeded',
          attemptNumber: 3,
          version: 3
        },
        {
          id: 'run-end',
          nodeId: 'end',
          nodeKind: 'End',
          pathId: 'path-end',
          status: 'succeeded',
          attemptNumber: 1,
          version: 1
        }
      ]
    });
    // The canvas names a retried node "第 N 次"; the debug trail must keep that
    // count so a node that needed three attempts is not read as a first-try pass.
    expect(trail.find((node) => node.nodeId === 'model')?.attemptNumber).toBe(3);
    expect(trail.find((node) => node.nodeId === 'end')?.attemptNumber).toBe(1);
  });
});
