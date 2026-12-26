import { overlayWidth } from '@keeco/components/basic/Overlays';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  InteractiveType,
  useClientContext,
  usePlaygroundTools,
  ValidateTrigger,
  WorkflowDragService
} from '@flowgram.ai/free-layout-editor';
import { WorkflowLinesLayer } from '@flowgram.ai/free-lines-plugin';
import { App } from 'antd';
import { useEffect, useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createDefaultEditorDocument } from './WorkflowCanvasAdapter';
import {
  createCatalogNode,
  createGuidedWorkflowSpec,
  createInitialWorkflowSpec,
  createRunnableWorkflowSpec,
  ensureWorkflowRuntimeSchemas,
  PROMPT_TEMPLATE_PLACEHOLDER
} from '../model/agentDraftFactory';
import { canvasCatalogMaterials, nativeNodeMaterials } from '../components/NodeCatalog';
import { workflowRuntimeEdgeKey } from '../model/workflowExecutionPresentation';
import { validateWorkflowSpecDraft } from '../model/workflowValidation';
import { setWorkflowExtensionInputSchema } from '../model/workflowResourceBinding';
import {
  applyUCPDAPAuthorizationRecipe,
  createUCPDAPAuthorizationRecipe
} from '../model/ucpDapAuthorizationRecipe';
import {
  appendAuthorizationGroup,
  createUCPDAPAuthorizationGroup
} from '../model/ucpDapAuthorizationGroup';
import { FLOWGRAM_NODE_SIZE, flowgramNodeRegistries } from './flowgramNodeRegistries';
import { flowgramPortID } from './flowgramPorts';
import { WorkflowCanvas } from './WorkflowCanvas';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';

async function expandSettings(container: HTMLElement, label = '更多设置') {
  const summary = within(container).getByLabelText(`展开${label}`);
  fireEvent.click(summary);
  await waitFor(() => expect(summary.getAttribute('aria-label')).toBe(`收起${label}`));
}

vi.mock('@flowgram.ai/form-materials', async () => {
  const { JsonSchemaUtils } = await import('@flowgram.ai/json-schema');
  return {
    JsonSchemaUtils,
    useVariableTree: () => [],
    JsonSchemaTypePresetProvider: ({ children }: { children: ReactNode }) => <>{children}</>
  };
});
vi.mock('@keeco/components/advanced/WorkflowFields', async () => {
  const { JsonSchemaUtils } = await import('@flowgram.ai/json-schema');
  return {
    JsonSchemaUtils,
    JsonSchemaTypePresetProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    JsonCodeEditor: ({
      value,
      onChange
    }: {
      value?: string;
      onChange?: (value: string) => void;
    }) => (
      <textarea
        aria-label="FlowGram JSON 编辑器"
        value={value ?? ''}
        onChange={(event) => onChange?.(event.target.value)}
      />
    ),
    PromptEditor: ({
      value,
      onChange
    }: {
      value?: { type: 'template'; content?: string };
      onChange: (value: { type: 'template'; content?: string }) => void;
    }) => (
      <textarea
        aria-label="提示词模板"
        value={value?.content ?? ''}
        onChange={(event) => onChange({ type: 'template', content: event.target.value })}
      />
    ),
    EditorVariableTagInject: () => null,
    VariableSelector: ({
      value,
      onChange,
      config,
      includeSchema
    }: {
      value?: string[];
      onChange: (value?: string[]) => void;
      config?: { placeholder?: string };
      includeSchema?: { type?: string; format?: string } | { type?: string; format?: string }[];
    }) => (
      <select
        aria-label={config?.placeholder ?? '选择上游变量'}
        data-include-schema-type={Array.isArray(includeSchema) ? undefined : includeSchema?.type}
        data-include-schema-types={
          Array.isArray(includeSchema) ? includeSchema.map(({ type }) => type).join(',') : undefined
        }
        data-include-schema-format={
          Array.isArray(includeSchema) ? undefined : includeSchema?.format
        }
        value={value?.join('.') ?? ''}
        onChange={(event) =>
          onChange(event.target.value ? event.target.value.split('.') : undefined)
        }
      >
        <option value="">请选择</option>
        <option value="start.request.question">开始 · request.question</option>
        <option value="compose-answer.text">提示词 · text</option>
      </select>
    )
  };
});

vi.mock('@keeco/components/advanced/CodeEditor', () => ({
  default: ({
    value,
    onChange,
    options
  }: {
    value?: string;
    onChange?: (value?: string) => void;
    options?: { ariaLabel?: string };
  }) => (
    <textarea
      aria-label={options?.ariaLabel ?? 'Monaco 编辑器'}
      value={value ?? ''}
      onChange={(event) => onChange?.(event.target.value)}
    />
  )
}));

vi.mock('@keeco/components/advanced/monacoWorkers', () => ({ installMonacoWorkers: vi.fn() }));

afterEach(cleanup);

function OperationReloadProbe({ onCapture }: { onCapture: (spy: MockInstance) => void }) {
  const context = useClientContext();

  useEffect(() => {
    const spy = vi.spyOn(context.operation, 'fromJSON');
    onCapture(spy);
    return () => spy.mockRestore();
  }, [context, onCapture]);

  return null;
}

function NativeSerialConnectionProbe() {
  const context = useClientContext();

  function connect(fromNodeId: string, fromPortId: string, toNodeId: string, toPortId: string) {
    const fromPort = context.document
      .getNode(fromNodeId)
      ?.ports.getPortEntityByKey('output', flowgramPortID(fromNodeId, 'output', fromPortId));
    const toPort = context.document
      .getNode(toNodeId)
      ?.ports.getPortEntityByKey('input', flowgramPortID(toNodeId, 'input', toPortId));
    if (!fromPort || !toPort) throw new Error('测试节点端口不存在');
    context.document.linesManager.createLine({
      from: fromNodeId,
      fromPort: fromPort.portID,
      to: toNodeId,
      toPort: toPort.portID
    });
  }

  return (
    <button
      onClick={() => {
        connect('start', 'success', 'prompt', 'control');
        connect('prompt', 'success', 'end', 'control');
      }}
    >
      创建原生串行连线
    </button>
  );
}

function NativeLineHoverProbe() {
  const context = useClientContext();
  return (
    <button
      onClick={() => {
        const line = context.document.linesManager.getAllAvailableLines()[0];
        if (!line) throw new Error('测试连线不存在');
        const layer = context.playground.getLayer(WorkflowLinesLayer);
        if (!layer?.options.renderInsideLine) throw new Error('测试连线渲染器未安装');
        layer.hoverService.updateHoveredKey(line.id);
      }}
    >
      悬停第一条原生连线
    </button>
  );
}

function NativeLineSelectionProbe() {
  const context = useClientContext();
  return (
    <button
      onClick={() => {
        const line = context.document.linesManager.getAllAvailableLines()[0];
        if (!line) throw new Error('测试连线不存在');
        context.selection.selection = [line];
      }}
    >
      选择第一条原生连线
    </button>
  );
}

function MultiNodeSelectionProbe({ nodeIds }: { nodeIds: readonly string[] }) {
  const context = useClientContext();
  return (
    <button
      onClick={() => {
        context.selection.selection = nodeIds.flatMap((nodeId) => {
          const node = context.document.getNode(nodeId);
          return node ? [node] : [];
        });
      }}
    >
      选择节点组
    </button>
  );
}

function CanvasSelectionReadProbe() {
  const context = useClientContext();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  return (
    <>
      <button
        type="button"
        onClick={() => setSelectedIds(context.selection.selection.map(({ id }) => String(id)))}
      >
        读取画布选择
      </button>
      <output aria-label="当前画布选择">{selectedIds.join('|')}</output>
    </>
  );
}

function CanvasInteractiveTypeProbe() {
  const tools = usePlaygroundTools();
  return <output aria-label="画布交互模式">{tools.interactiveType}</output>;
}

function createConditionalCanvasSpec() {
  const spec = createGuidedWorkflowSpec({
    key: 'conditional-lines',
    name: 'conditional-lines',
    goal: '显示条件分支与实际经过的路径',
    sandbox: false
  });
  const condition = createCatalogNode('Condition', 'decision');
  const fallback = createCatalogNode('Prompt', 'fallback');
  spec.graph.nodes.push(condition, fallback);
  spec.graph.controlEdges = [
    {
      from: { nodeId: 'start', port: 'success' },
      to: { nodeId: condition.id, port: 'control' }
    },
    {
      from: { nodeId: condition.id, port: 'if' },
      to: { nodeId: 'compose-answer', port: 'control' }
    },
    {
      from: { nodeId: condition.id, port: 'else' },
      to: { nodeId: fallback.id, port: 'control' }
    }
  ];
  return spec;
}

describe('WorkflowCanvas render', () => {
  it('renders a newly inserted authorization recipe as one card even when root visibility is explicit', async () => {
    const original = createInitialWorkflowSpec({
      key: 'collapsed-authorization-render',
      name: 'collapsed-authorization-render',
      goal: 'render one authorization card',
      sandbox: false
    });
    const recipe = createUCPDAPAuthorizationRecipe(original, {
      definitionRevisionDigest: `sha256:${'a'.repeat(64)}`,
      approverUserId: 'pgXEmM7ePtqL'
    });
    const start = original.graph.nodes.find(({ kind }) => kind === 'Start')!;
    const end = original.graph.nodes.find(({ kind }) => kind === 'End')!;
    const spec = applyUCPDAPAuthorizationRecipe(original, recipe, {
      edgeIndexesToDelete: [0],
      edgesToAdd: [
        {
          from: { nodeId: start.id, port: 'success' },
          to: { nodeId: recipe.entryNodeId, port: 'control' }
        },
        {
          from: { nodeId: recipe.entryNodeId, port: 'success' },
          to: { nodeId: end.id, port: 'control' }
        }
      ]
    });
    const editor = appendAuthorizationGroup(
      createDefaultEditorDocument(spec.graph),
      createUCPDAPAuthorizationGroup(recipe, { x: 440, y: 120 })
    );

    const view = render(
      <WorkflowCanvas
        spec={spec}
        editor={editor}
        issues={[]}
        visibleNodeIds={new Set(spec.graph.nodes.map(({ id }) => id))}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    await waitFor(() => {
      expect(view.container.querySelectorAll('[data-flowgram-node-form]')).toHaveLength(3);
    });
    expect(screen.getByLabelText('授权 SDK 配置')).toBeTruthy();
    expect(view.container.querySelector('[data-flowgram-node-form="Condition"]')).toBeNull();
    expect(view.container.querySelector('[data-flowgram-node-form="HumanApproval"]')).toBeNull();
  });

  it('lets keyboard users enter the canvas and selects a node revealed from search or issues', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'keyboard-canvas-entry',
      name: 'keyboard-canvas-entry',
      goal: '键盘可进入并操作画布',
      sandbox: false
    });
    const renderCanvas = (revealRequest?: { nodeId: string; requestKey: string }) => (
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        revealRequest={revealRequest}
        toolbar={<CanvasSelectionReadProbe />}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );
    const view = render(renderCanvas());
    const shell = view.container.querySelector<HTMLElement>(
      '.agent-workbench-design-canvas-shell'
    )!;

    expect(shell.tabIndex).toBe(0);
    view.rerender(renderCanvas({ nodeId: 'compose-answer', requestKey: 'finder:1' }));
    await waitFor(() => expect(document.activeElement).toBe(shell));
    fireEvent.click(screen.getByRole('button', { name: '读取画布选择' }));
    expect(screen.getByRole('status', { name: '当前画布选择' }).textContent).toBe('compose-answer');
  });

  it('opens the selected node form from the finder on a phone without reaching an offscreen expand button', async () => {
    const original = window.matchMedia;
    const media = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...original.call(window, query),
      matches: query === MOBILE_FORM_QUERY || query === '(prefers-reduced-motion: reduce)'
    }));
    try {
      const spec = createGuidedWorkflowSpec({
        key: 'phone-finder',
        name: 'phone-finder',
        goal: '配置节点',
        sandbox: false
      });
      render(
        <WorkflowCanvas
          spec={spec}
          editor={createDefaultEditorDocument(spec.graph)}
          issues={[]}
          revealRequest={{ nodeId: 'compose-answer', requestKey: 'finder:phone' }}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
        />
      );
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByRole('textbox', { name: '步骤名称 · 简体中文' })).toBeTruthy();
      expect(dialog.textContent).toContain('节点配置');
      expect(document.querySelector('.workflow-canvas-zoom')?.textContent).toMatch(/^\d+%$/);
    } finally {
      cleanup();
      media.mockRestore();
    }
  });

  it('edits a business step name inside the node form and persists it with the workflow', async () => {
    const initialSpec = createGuidedWorkflowSpec({
      key: 'editable-node-name',
      name: 'editable-node-name',
      goal: '让复杂工作流中的每一步都有业务名称',
      sandbox: false
    });
    const prompt = initialSpec.graph.nodes.find(({ id }) => id === 'compose-answer');
    if (!prompt) throw new Error('fixture requires prompt node');
    Object.assign(prompt, { displayName: '生成首稿' });
    const onAlignedDocumentChange = vi.fn();

    function ControlledCanvas() {
      const [document, setDocument] = useState({
        spec: initialSpec,
        editor: createDefaultEditorDocument(initialSpec.graph)
      });
      return (
        <WorkflowCanvas
          spec={document.spec}
          editor={document.editor}
          issues={[]}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onAlignedDocumentChange={(next) => {
            onAlignedDocumentChange(next);
            setDocument(next);
          }}
        />
      );
    }

    render(
      <App>
        <ControlledCanvas />
      </App>
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });

    fireEvent.click(screen.getByRole('button', { name: '展开生成首稿节点' }));
    const nameInput = screen.getByRole('textbox', { name: '步骤名称 · 标准字段' });
    fireEvent.change(nameInput, { target: { value: '复核最终答复' } });
    fireEvent.blur(nameInput);

    await waitFor(() => {
      const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
        { spec: typeof initialSpec } | undefined;
      const renamed = latest?.spec.graph.nodes.find(({ id }) => id === 'compose-answer') as
        (typeof prompt & { displayName?: string }) | undefined;
      expect(renamed?.displayName).toBe('复核最终答复');
    });
    expect(screen.getByRole('button', { name: '折叠复核最终答复节点' })).toBeTruthy();
  });

  it('keeps serial continuation on the FlowGram port instead of duplicating it inside the node', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'visible-serial-continuation',
      name: 'visible-serial-continuation',
      goal: '通过端口继续串行编排',
      sandbox: false
    });

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onInsertFromPort={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    expect(screen.queryByRole('button', { name: '从开始的下一步出口继续添加节点' })).toBeNull();
    expect(container.querySelector('.agent-flow-node-control-ports')).toBeNull();
    expect(container.querySelector('[data-port-entity-id*="start::output::success"]')).toBeTruthy();
  });

  it('opens the exact-port continuation picker by clicking an output port', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'port-click-continuation',
      name: 'port-click-continuation',
      goal: '点击出口继续添加节点',
      sandbox: false
    });
    const onInsertFromPort = vi.fn();
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onInsertFromPort={onInsertFromPort}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );
    const outputPort = container.querySelector<HTMLElement>(
      '[data-port-entity-id*="start::output::success"]'
    );
    expect(outputPort).toBeTruthy();

    fireEvent.click(outputPort as HTMLElement, { clientX: 180, clientY: 180 });

    const picker = await screen.findByRole('dialog', { name: '选择下一个节点' });
    expect(within(picker).getByText('开始 · 下一步')).toBeTruthy();
    fireEvent.change(within(picker).getByRole('textbox', { name: '搜索下一个节点' }), {
      target: { value: '数据转换' }
    });
    fireEvent.click(within(picker).getByRole('button', { name: /数据转换/ }));
    expect(onInsertFromPort).toHaveBeenCalledWith('Transform', {
      sourceNodeId: 'start',
      sourcePort: 'success'
    });
  });

  it('opens the continuation picker from the hovered line-center add button', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'line-center-continuation',
      name: 'line-center-continuation',
      goal: '从连线中间插入节点',
      sandbox: false
    });
    const onInsertFromPort = vi.fn();
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        toolbar={<NativeLineHoverProbe />}
        onAddNode={() => undefined}
        onInsertFromPort={onInsertFromPort}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );
    expect(container.querySelector('.gedit-flow-activity-edge')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '悬停第一条原生连线' }));

    const add = await screen.findByRole('button', {
      name: /在 开始 到 .+ 的连线中添加节点/
    });
    fireEvent.click(add);

    const picker = await screen.findByRole('dialog', { name: '选择下一个节点' });
    fireEvent.change(within(picker).getByRole('textbox', { name: '搜索下一个节点' }), {
      target: { value: '数据转换' }
    });
    fireEvent.click(within(picker).getByRole('button', { name: /数据转换/ }));
    expect(onInsertFromPort).toHaveBeenCalledWith('Transform', {
      sourceNodeId: 'start',
      sourcePort: 'success',
      targetNodeId: 'compose-answer',
      targetPort: 'control'
    });
  });

  it('disconnects a hovered native line through the canonical graph action', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'line-disconnect',
      name: 'line-disconnect',
      goal: '显式断开原生连线',
      sandbox: false
    });
    const onDeleteEdges = vi.fn();

    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        toolbar={<NativeLineHoverProbe />}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={onDeleteEdges}
        onViewportChange={() => undefined}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '悬停第一条原生连线' }));

    fireEvent.click(
      await screen.findByRole('button', {
        name: '断开 start 到 compose-answer 的连线'
      })
    );
    expect(onDeleteEdges).toHaveBeenCalledWith([0]);
  });

  it('deletes a selected native line as one canonical keyboard transaction', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'line-keyboard-disconnect',
      name: 'line-keyboard-disconnect',
      goal: '选中连线后可以直接用键盘断开',
      sandbox: false
    });
    const onAlignedDocumentChange = vi.fn();
    const onDeleteEdges = vi.fn();
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        toolbar={<NativeLineSelectionProbe />}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={onDeleteEdges}
        onViewportChange={() => undefined}
        onAlignedDocumentChange={onAlignedDocumentChange}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '选择第一条原生连线' }));
    const shell = container.querySelector<HTMLElement>('.agent-workbench-design-canvas-shell')!;
    fireEvent.keyDown(shell, { key: 'Delete' });

    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalledTimes(1));
    const next = onAlignedDocumentChange.mock.calls[0]?.[0] as { spec: typeof spec } | undefined;
    expect(next?.spec.graph.controlEdges).toEqual(spec.graph.controlEdges.slice(1));
    expect(onDeleteEdges).not.toHaveBeenCalled();
  });

  it('labels conditional routes and exposes the path taken by the latest run', async () => {
    const spec = createConditionalCanvasSpec();
    spec.graph.controlEdges = spec.graph.controlEdges.map((edge) =>
      edge.from.nodeId === 'decision' && edge.from.port === 'else'
        ? { ...edge, to: { nodeId: 'compose-answer', port: 'control' } }
        : edge
    );
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        readOnly
        runtimeSnapshot={{
          executionId: 'execution-conditional',
          executionStatus: 'succeeded',
          nodes: new Map([
            ['decision', { status: 'succeeded', attemptNumber: 1 }],
            ['compose-answer', { status: 'succeeded', attemptNumber: 1 }],
            ['fallback', { status: 'pending', attemptNumber: 0 }]
          ]),
          edges: new Map([
            [
              workflowRuntimeEdgeKey({
                fromNodeId: 'decision',
                fromPort: 'if',
                toNodeId: 'compose-answer',
                toPort: 'control'
              }),
              {
                fromNodeId: 'decision',
                fromPort: 'if',
                toNodeId: 'compose-answer',
                toPort: 'control',
                status: 'consumed',
                activeCount: 0,
                consumedCount: 1,
                skippedCount: 0,
                traversalCount: 1,
                pathIds: ['path-match'],
                latestIteration: 0
              }
            ],
            [
              workflowRuntimeEdgeKey({
                fromNodeId: 'decision',
                fromPort: 'else',
                toNodeId: 'compose-answer',
                toPort: 'control'
              }),
              {
                fromNodeId: 'decision',
                fromPort: 'else',
                toNodeId: 'compose-answer',
                toPort: 'control',
                status: 'skipped',
                activeCount: 0,
                consumedCount: 0,
                skippedCount: 1,
                traversalCount: 0,
                pathIds: ['path-fallback'],
                latestIteration: 0
              }
            ]
          ])
        }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    await waitFor(() => {
      expect(container.querySelector('[data-edge-from-port="if"]')).toBeTruthy();
      expect(container.querySelector('[data-edge-from-port="else"]')).toBeTruthy();
    });
    const matched = container.querySelector<HTMLElement>('[data-edge-from-port="if"]');
    const fallback = container.querySelector<HTMLElement>('[data-edge-from-port="else"]');
    expect(within(matched as HTMLElement).getByText('满足条件')).toBeTruthy();
    expect(matched?.dataset.edgeRuntimeState).toBe('taken');
    expect(within(fallback as HTMLElement).getByText('否则')).toBeTruthy();
    expect(fallback?.dataset.edgeRuntimeState).toBe('skipped');
    expect(container.querySelector('[data-flowgram-line-add]')).toBeNull();
  });

  it('does not paint a line into a terminal node that never ran as a successful path', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'terminal-not-run-line',
      name: 'terminal-not-run-line',
      goal: '失败后的下游连线不能显示成执行成功',
      sandbox: false
    });
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        readOnly
        runtimeSnapshot={{
          executionId: 'execution-failed',
          executionStatus: 'failed',
          nodes: new Map([
            ['start', { status: 'succeeded', attemptNumber: 1 }],
            ['compose-answer', { status: 'failed', attemptNumber: 1 }],
            ['end', { status: 'not_run', attemptNumber: 0 }]
          ])
        }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    await waitFor(() => {
      expect(container.querySelector('.agent-workbench-line--error')).toBeTruthy();
      expect(container.querySelector('.agent-workbench-line--idle')).toBeTruthy();
    });
    expect(container.querySelector('.agent-workbench-line--success')).toBeNull();
  });

  it('opens the exact-port continuation picker after a line is drawn onto blank canvas', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'blank-line-continuation',
      name: 'blank-line-continuation',
      goal: '从连线继续添加节点',
      sandbox: false
    });
    const onInsertFromPort = vi.fn();
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onInsertFromPort={onInsertFromPort}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );
    const outputPort = container.querySelector<HTMLElement>(
      '[data-port-entity-id*="start::output::success"]'
    );
    expect(outputPort).toBeTruthy();

    fireEvent.mouseDown(outputPort as HTMLElement, {
      button: 0,
      clientX: 180,
      clientY: 180
    });
    fireEvent.mouseMove(document, { clientX: 720, clientY: 520 });
    fireEvent.mouseUp(document, { clientX: 720, clientY: 520 });

    const picker = await screen.findByRole('dialog', { name: '选择下一个节点' });
    expect(within(picker).getByText('开始 · 下一步')).toBeTruthy();
    fireEvent.change(within(picker).getByRole('textbox', { name: '搜索下一个节点' }), {
      target: { value: '数据转换' }
    });
    fireEvent.click(within(picker).getByRole('button', { name: /数据转换/ }));
    expect(onInsertFromPort).toHaveBeenCalledWith('Transform', {
      sourceNodeId: 'start',
      sourcePort: 'success'
    });
  });

  it('persists FlowGram-native serial connections into the canonical graph', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'native-serial-connection',
      name: 'native-serial-connection',
      goal: '原生连线写入 canonical graph',
      sandbox: false
    });
    const prompt = spec.graph.nodes.find(({ id }) => id === 'compose-answer');
    if (!prompt) throw new Error('fixture requires prompt node');
    prompt.id = 'prompt';
    spec.graph.controlEdges = [];
    const onAlignedDocumentChange = vi.fn();

    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        toolbar={<NativeSerialConnectionProbe />}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
        onAlignedDocumentChange={onAlignedDocumentChange}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '创建原生串行连线' }));

    await waitFor(
      () => {
        const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
          { spec: typeof spec } | undefined;
        expect(latest?.spec.graph.controlEdges).toEqual([
          {
            from: { nodeId: 'start', port: 'success' },
            to: { nodeId: 'prompt', port: 'control' }
          },
          {
            from: { nodeId: 'prompt', port: 'success' },
            to: { nodeId: 'end', port: 'control' }
          }
        ]);
      },
      { timeout: 300 }
    );
  });

  it('shows exact serial steps and calls out nodes that cannot execute', () => {
    const serialSpec = createGuidedWorkflowSpec({
      key: 'serial-step-presentation',
      name: 'serial-step-presentation',
      goal: '在节点上表达真实执行顺序',
      sandbox: false
    });
    const { container, rerender } = render(
      <WorkflowCanvas
        spec={serialSpec}
        editor={createDefaultEditorDocument(serialSpec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    expect(screen.getByLabelText('串行执行第 1 步，共 3 步')).toBeTruthy();
    expect(screen.getByLabelText('串行执行第 2 步，共 3 步')).toBeTruthy();
    expect(screen.getByLabelText('串行执行第 3 步，共 3 步')).toBeTruthy();

    const disconnectedSpec = structuredClone(serialSpec);
    disconnectedSpec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];
    rerender(
      <WorkflowCanvas
        spec={disconnectedSpec}
        editor={createDefaultEditorDocument(disconnectedSpec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const promptForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="Prompt"]');
    expect(promptForm).toBeTruthy();
    expect(within(promptForm as HTMLElement).getByText('未接入')).toBeTruthy();
    expect(screen.queryByLabelText(/串行执行第/)).toBeNull();
  });

  it('renders the latest real execution state on the matching canvas node', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'runtime-overlay',
      name: 'runtime-overlay',
      goal: 'runtime-overlay',
      sandbox: false
    });
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        runtimeSnapshot={{
          executionId: 'execution-1',
          executionStatus: 'failed',
          nodes: new Map([
            [
              'compose-answer',
              {
                status: 'failed',
                attemptNumber: 2,
                failureCode: 'MODEL_TIMEOUT',
                latencyMillis: 1_250,
                nodeRunId: 'run-compose-answer',
                pathId: 'path-compose-answer',
                iteration: 1,
                io: {
                  inputDigest: `sha256:${'a'.repeat(64)}`,
                  outputDigest: `sha256:${'b'.repeat(64)}`,
                  redacted: true,
                  policy: 'debug-safe-preview'
                },
                output: { answer: '真实运行结果' }
              }
            ]
          ])
        }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const promptForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="Prompt"]');
    expect(promptForm?.dataset.nodeRunStatus).toBe('failed');
    const result = within(promptForm as HTMLElement).getByRole('status', {
      name: '提示词模板节点试运行结果'
    });
    expect(within(result).getByText('失败')).toBeTruthy();
    expect(within(result).getByText('1.3 秒')).toBeTruthy();
    expect(within(result).getByText('模型调用超时')).toBeTruthy();
    fireEvent.click(
      within(result).getByRole('button', {
        name: '查看提示词模板节点运行详情'
      })
    );
    const details = screen.getByRole('region', { name: '提示词模板节点运行详情' });
    expect(within(details).getByText('真实运行结果')).toBeTruthy();
    expect(within(details).getByText('第 2 轮')).toBeTruthy();
    expect(within(details).getByText('数据已脱敏，仅保留摘要')).toBeTruthy();
    expect(within(details).getByText('查看耗时最长的节点，优化该步骤的配置。')).toBeTruthy();
    expect(within(details).getByText(/MODEL_TIMEOUT/)).toBeTruthy();
  });

  it('names a child execution failure on the canvas node when the node has no own failure code', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'runtime-child-failure',
      name: 'runtime-child-failure',
      goal: 'runtime-child-failure',
      sandbox: false
    });
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        runtimeSnapshot={{
          executionId: 'execution-child',
          executionStatus: 'failed',
          nodes: new Map([
            [
              'compose-answer',
              {
                status: 'failed',
                attemptNumber: 1,
                childExecutionId: 'child-execution-1',
                childFailureCode: 'model_provider_timeout',
                nodeRunId: 'run-compose-answer',
                pathId: 'path-compose-answer'
              }
            ]
          ])
        }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );
    const promptForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="Prompt"]');
    // A sub-workflow node surfaces its child execution's failure through
    // childFailureCode; the observability, session and debug surfaces fall back
    // to it, so the canvas node must not read a failed child as healthy.
    expect(within(promptForm as HTMLElement).getByText('模型调用超时')).toBeTruthy();
  });

  it('keeps an incomplete Prompt editable and locates its empty editor from validation', () => {
    const spec = createInitialWorkflowSpec({
      key: 'prompt-field-validation',
      name: '提示词字段校验',
      goal: '直接定位空提示词',
      sandbox: false
    });
    spec.graph.nodes.push(createCatalogNode('Prompt', 'prompt'));

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={validateWorkflowSpecDraft(spec).issues}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDuplicateNode={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );
    const promptForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="Prompt"]');
    expect(promptForm).toBeTruthy();
    fireEvent.click(
      within(promptForm as HTMLElement).getByRole('button', {
        name: '展开提示词模板节点'
      })
    );

    const editor = within(promptForm as HTMLElement).getByRole('textbox', {
      name: '提示词模板'
    }) as HTMLTextAreaElement;
    expect(editor.value).toBe('');
    const field = promptForm?.querySelector<HTMLElement>(
      '[data-workflow-validation-reason="prompt_template_required"]'
    );
    expect(field?.getAttribute('aria-invalid')).toBe('true');
    expect(within(field as HTMLElement).getByText('写下要交给后续步骤的内容。')).toBeTruthy();

    const checklist = within(promptForm as HTMLElement).getByRole('alert', {
      name: '节点校验问题'
    });
    fireEvent.click(
      within(checklist).getByRole('button', {
        name: '处理：提示词内容还没填写'
      })
    );
    expect(document.activeElement).toBe(editor);
  });

  it('shows enterprise and approval requirements at the control that resolves them', async () => {
    const draft = createInitialWorkflowSpec({
      key: 'business-node-inline-validation',
      name: '业务节点就地校验',
      goal: '减少节点配置猜测',
      sandbox: false
    });
    draft.graph.nodes.push(
      createCatalogNode('SendEmail', 'send-email'),
      createCatalogNode('HumanApproval', 'approval')
    );
    const spec = ensureWorkflowRuntimeSchemas(draft);

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={validateWorkflowSpecDraft(spec).issues}
        resources={{ models: [], schemas: spec.graph.schemas }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const emailForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="SendEmail"]');
    const approvalForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="HumanApproval"]'
    );
    expect(emailForm).toBeTruthy();
    expect(approvalForm).toBeTruthy();
    fireEvent.click(
      within(emailForm as HTMLElement).getByRole('button', { name: '展开发送邮件节点' })
    );
    fireEvent.click(
      within(approvalForm as HTMLElement).getByRole('button', { name: '展开人工审批节点' })
    );

    expect(
      emailForm?.querySelector(
        '[data-workflow-validation-reason="enterprise_configuration_required"]'
      )
    ).toBeTruthy();
    expect(within(emailForm as HTMLElement).getByText('填写一个可用的企业连接标识。')).toBeTruthy();
    await expandSettings(emailForm as HTMLElement);
    expect(
      emailForm?.querySelector('[data-workflow-validation-reason="enterprise_input_required"]')
    ).toBeTruthy();
    expect(within(emailForm as HTMLElement).getByText('EmailRequest')).toBeTruthy();

    expect(
      approvalForm?.querySelector('[data-workflow-validation-reason="approval_approver_required"]')
    ).toBeTruthy();
    expect(within(approvalForm as HTMLElement).getByText('至少选择一位审批人。')).toBeTruthy();
  });

  it('persists extension mode before selecting a plugin without accepting an unresolved binding', async () => {
    const draft = createInitialWorkflowSpec({
      key: 'document-extension-mode',
      name: '文档扩展配置',
      goal: '选择已安装的文档工具',
      sandbox: false
    });
    draft.graph.nodes.push(createCatalogNode('DocumentOperation', 'document-operation'));
    const initialSpec = ensureWorkflowRuntimeSchemas(draft);
    const onAlignedDocumentChange = vi.fn();
    function ControlledCanvas() {
      const [document, setDocument] = useState({
        spec: initialSpec,
        editor: createDefaultEditorDocument(initialSpec.graph)
      });
      return (
        <WorkflowCanvas
          spec={document.spec}
          editor={document.editor}
          issues={validateWorkflowSpecDraft(document.spec).issues}
          resources={{
            models: [],
            plugins: [
              {
                bindingId: 'plugin-office',
                dependencyId: 'office',
                projectId: 'office',
                name: 'Office 实际操作',
                description: '文档工具',
                kind: 'plugin',
                operations: ['create', 'inspect'],
                revisionDigest: `sha256:${'a'.repeat(64)}`
              }
            ],
            schemas: document.spec.graph.schemas,
            onChangeExtensionInputSchema: (nodeId, schema) => {
              const next = setWorkflowExtensionInputSchema(document.spec, nodeId, schema);
              setDocument({ ...document, spec: next });
              return next.graph.nodes.find(({ id }) => id === nodeId)?.inputs[0]?.schemaRef;
            }
          }}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onAlignedDocumentChange={(next) => {
            onAlignedDocumentChange(next);
            setDocument(next);
          }}
        />
      );
    }
    render(
      <App>
        <ControlledCanvas />
      </App>
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开文档处理节点' }));
    fireEvent.click(screen.getByRole('radio', { name: '可选扩展' }));
    await waitFor(() => {
      const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
        { spec: typeof initialSpec } | undefined;
      const node = latest?.spec.graph.nodes.find(({ id }) => id === 'document-operation');
      expect(node?.kind === 'DocumentOperation' && node.config.enterpriseAction.setupMode).toBe(
        'extension'
      );
      expect(
        latest &&
          validateWorkflowSpecDraft(latest.spec).issues.some(
            ({ reason }) => reason === 'enterprise_configuration_required'
          )
      ).toBe(true);
    });
    expect(screen.getByRole('combobox', { name: '扩展插件' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '企业连接' })).toBeNull();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '扩展插件' }));
    fireEvent.click(await screen.findByText('Office 实际操作 · 插件'));
    await waitFor(() => {
      const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
        { spec: typeof initialSpec } | undefined;
      const node = latest?.spec.graph.nodes.find(({ id }) => id === 'document-operation');
      expect(node?.kind === 'DocumentOperation' && node.config.enterpriseAction).toEqual({
        setupMode: 'extension',
        pluginBindingId: 'plugin-office',
        operation: 'create'
      });
    });
    await expandSettings(document.body);
    await expandSettings(document.body, '请求数据结构');
    const requestSchema = {
      type: 'object',
      enum: [],
      properties: [
        {
          name: 'arguments',
          schema: { type: 'object', enum: [], properties: [], required: [] }
        }
      ],
      required: ['arguments']
    };
    fireEvent.change(screen.getByRole('textbox', { name: '插件请求数据结构' }), {
      target: { value: JSON.stringify(requestSchema) }
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.change(screen.getByRole('textbox', { name: '参数名' }), {
      target: { value: 'format' }
    });
    await waitFor(() => {
      const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
        { spec: typeof initialSpec } | undefined;
      const node = latest?.spec.graph.nodes.find(({ id }) => id === 'document-operation');
      expect(node?.inputs[0]?.schemaRef).toBe('#/schemas/PluginRequest1');
      expect(node?.outputs[0]?.name).toBe('format');
      expect(
        latest?.spec.graph.schemas.find(({ name }) => name === 'PluginRequest1')?.schema
      ).toEqual(requestSchema);
    });
  }, 30_000);

  it('edits intent recognition business settings and keeps branch routing in sync', async () => {
    const draft = createInitialWorkflowSpec({
      key: 'intent-detector-form',
      name: '意图识别表单',
      goal: '业务化配置意图分类分支',
      sandbox: false
    });
    const detect = createCatalogNode('IntentDetector', 'detect');
    draft.graph.nodes.push(detect);
    const initialSpec = ensureWorkflowRuntimeSchemas(draft);
    const initialIssues = validateWorkflowSpecDraft(initialSpec).issues;
    const onAlignedDocumentChange = vi.fn();

    function ControlledCanvas() {
      const [document, setDocument] = useState({
        spec: initialSpec,
        editor: createDefaultEditorDocument(initialSpec.graph)
      });
      return (
        <WorkflowCanvas
          spec={document.spec}
          editor={document.editor}
          issues={initialIssues}
          resources={{ models: [], schemas: initialSpec.graph.schemas }}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onAlignedDocumentChange={(next) => {
            onAlignedDocumentChange(next);
            setDocument(next);
          }}
        />
      );
    }

    const latestIntentDetector = () => {
      const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
        { spec: typeof initialSpec } | undefined;
      const node = latest?.spec.graph.nodes.find(({ id }) => id === 'detect');
      return node?.kind === 'IntentDetector' ? node.config.intentDetector : undefined;
    };

    const { container } = render(
      <App>
        <ControlledCanvas />
      </App>
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });

    const detectForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="IntentDetector"]'
    );
    expect(detectForm).toBeTruthy();
    fireEvent.click(
      within(detectForm as HTMLElement).getByRole('button', { name: '展开意图识别节点' })
    );
    expect(
      within(detectForm as HTMLElement).getByRole('region', { name: '意图识别节点配置' })
    ).toBeTruthy();

    // 模型选择：控件在场，未选模型时校验锚定到该控件。
    expect(
      within(detectForm as HTMLElement).getByRole('combobox', { name: '使用哪个模型识别意图' })
    ).toBeTruthy();
    expect(
      detectForm?.querySelector('[data-workflow-validation-reason="model_required"]')
    ).toBeTruthy();

    // 每个意图都带名称、说明与示例语句控件。
    expect(
      within(detectForm as HTMLElement).getAllByRole('textbox', { name: '意图名称' })
    ).toHaveLength(2);
    expect(
      within(detectForm as HTMLElement).getAllByRole('textbox', { name: '意图说明' })
    ).toHaveLength(2);
    expect(
      within(detectForm as HTMLElement).getAllByRole('combobox', { name: '示例语句' })
    ).toHaveLength(2);

    // 未识别分支：固定兜底出口，与意图分支并列展示。
    const intentFallback = within(detectForm as HTMLElement).getByRole('region', {
      name: '未识别分支'
    });
    expect(intentFallback).toBeTruthy();
    expect(within(intentFallback).getByText('未识别时进入')).toBeTruthy();
    expect(within(intentFallback).getByText('其他')).toBeTruthy();

    // 意图增删：新意图以序号命名，改名后写入 spec。
    fireEvent.click(within(detectForm as HTMLElement).getByRole('button', { name: '添加意图' }));
    const addedName = (
      await within(detectForm as HTMLElement).findAllByRole('textbox', { name: '意图名称' })
    )[2] as HTMLInputElement;
    expect(addedName.value).toBe('intent-3');
    fireEvent.change(addedName, { target: { value: 'escalation' } });
    fireEvent.blur(addedName);
    await waitFor(() => {
      expect(latestIntentDetector()?.intents.map(({ name }) => name)).toEqual([
        'refund',
        'complaint',
        'escalation'
      ]);
    });
    expect(latestIntentDetector()?.defaultPort).toBe('other');

    // 删除意图：分支列表回到两个默认意图，未识别分支不受影响。
    // 列表字段提交后 FlowGram 可能重挂整个节点表单，因此从当前 DOM 重新取按钮。
    // onSpecChange runs before FlowGram commits the replacement node form.
    // Wait for the renamed row in the DOM before interacting with that form.
    await screen.findByText(/意图 #3.*escalation/);
    fireEvent.click(screen.getByRole('button', { name: '删除意图3' }));
    expect(latestIntentDetector()?.intents).toHaveLength(3);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /确\s*认/ }));
    await waitFor(
      () => {
        expect(latestIntentDetector()?.intents.map(({ name }) => name)).toEqual([
          'refund',
          'complaint'
        ]);
        expect(latestIntentDetector()?.defaultPort).toBe('other');
      },
      { timeout: 5_000 }
    );
    // 列表结构编辑会让 FlowGram 表单引擎在 jsdom 下同步重渲染整个画布，
    // 单次点击的渲染成本被放大到秒级（真实浏览器为毫秒级），因此显式放宽超时。
  }, 30_000);

  it('renders FlowGram shell without throwing', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'smoke',
      name: 'smoke',
      goal: 'smoke',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    const onAddNode = vi.fn();
    const onDuplicateNode = vi.fn();
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={editor}
        issues={[
          {
            code: 'configuration_mismatch',
            severity: 'error',
            path: 'graph.nodes[0].config',
            message: '开始节点配置不完整',
            nodeId: 'start'
          }
        ]}
        catalogInsertionContext={{
          mode: 'free',
          text: '单击独立添加，不会自动连线；拖到连线上可直接插入',
          intent: {}
        }}
        onAddNode={onAddNode}
        onSelect={() => undefined}
        onDuplicateNode={onDuplicateNode}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
        toolbar={<CanvasInteractiveTypeProbe />}
      />
    );
    expect(container.querySelector('[aria-label="工作流编辑画布"]')).toBeTruthy();
    const nodeForms = container.querySelectorAll<HTMLElement>('[data-flowgram-node-form]');
    const nodeCards = container.querySelectorAll<HTMLElement>('.agent-design-canvas-node');
    expect(nodeForms).toHaveLength(spec.graph.nodes.length);
    expect(nodeCards).toHaveLength(spec.graph.nodes.length);
    expect(container.querySelector('.agent-flow-node-material')).toBeNull();
    const renderedPorts = [...container.querySelectorAll<HTMLElement>('[data-port-entity-id]')];
    const renderedPortIds = renderedPorts.map((port) => port.dataset.portEntityId);
    expect(new Set(renderedPortIds).size).toBe(renderedPortIds.length);
    expect(renderedPortIds.some((portId) => portId?.includes('start::output::success'))).toBe(true);
    expect(renderedPortIds.some((portId) => portId?.includes('end::input::control'))).toBe(true);
    expect(container.querySelectorAll('.gedit-flow-activity-edge')).toHaveLength(
      spec.graph.controlEdges.length
    );
    const startCard = container
      .querySelector<HTMLElement>('[data-flowgram-node-form="Start"]')
      ?.closest<HTMLElement>('.agent-design-canvas-node');
    const startForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="Start"]');
    expect(startForm?.querySelector('[aria-label="复制开始节点"]')).toBeNull();
    expect(startForm?.querySelector('[aria-label="删除开始节点"]')).toBeNull();
    expect(startCard?.classList.contains('has-error')).toBe(true);
    expect(startForm?.getAttribute('data-node-issue-count')).toBe('1');
    expect(
      within(startCard as HTMLElement)
        .getByLabelText('1 个节点问题')
        .getAttribute('title')
    ).toBe('必要设置还没有完成');
    expect(nodeForms[0]?.querySelector('small')?.textContent).toBe('触发入口');
    expect(nodeForms[0]?.querySelector('small')?.getAttribute('title')).toBeNull();
    expect(container.querySelector('[title^="节点 ID："]')).toBeNull();
    expect(container.querySelector('[aria-label*="compose-answer"]')).toBeNull();
    nodeForms.forEach((form) => {
      const expandButton = within(form).getByRole('button', { name: /展开.+节点/ });
      expect(expandButton.getAttribute('aria-expanded')).toBe('false');
      expect(form.querySelector('[data-flowgram-node-form-body]')).toBeNull();
      expect(within(form).queryByRole('tab')).toBeNull();
    });
    const startExpandButton = within(startForm as HTMLElement).getByRole('button', {
      name: '展开开始节点'
    });
    fireEvent.click(startExpandButton);
    const inlineIssues = within(startForm as HTMLElement).getByRole('alert', {
      name: '节点校验问题'
    });
    expect(within(inlineIssues).getByText('必要设置还没有完成')).toBeTruthy();
    fireEvent.click(
      within(startForm as HTMLElement).getByRole('button', {
        name: '折叠开始节点'
      })
    );
    expect(screen.queryByRole('textbox', { name: '提示词模板' })).toBeNull();

    const promptForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="Prompt"]');
    expect(promptForm).toBeTruthy();
    const duplicatePromptButton = promptForm?.querySelector<HTMLButtonElement>(
      '[aria-label="复制提示词模板节点"]'
    );
    expect(duplicatePromptButton).toBeTruthy();
    fireEvent.click(duplicatePromptButton as HTMLButtonElement);
    expect(onDuplicateNode).toHaveBeenCalledWith('compose-answer');
    expect(promptForm?.querySelector('[aria-label="删除提示词模板节点"]')).toBeTruthy();
    const promptExpandButton = within(promptForm as HTMLElement).getByRole('button', {
      name: '展开提示词模板节点'
    });
    expect(promptForm?.querySelector('.agent-flow-node-heading')?.lastElementChild).toBe(
      promptExpandButton
    );
    fireEvent.click(promptForm?.closest('.agent-design-canvas-node') as HTMLElement);
    expect(promptExpandButton.getAttribute('aria-expanded')).toBe('false');
    expect(promptForm?.querySelector('[data-flowgram-node-form-body]')).toBeNull();
    fireEvent.click(promptExpandButton);
    expect(promptExpandButton.getAttribute('aria-expanded')).toBe('true');
    expect(
      within(promptForm as HTMLElement).getByRole('region', { name: '提示词模板节点配置' })
    ).toBeTruthy();
    expect(within(promptForm as HTMLElement).queryByText('编写模板')).toBeNull();
    expect(within(promptForm as HTMLElement).queryByText('输入映射')).toBeNull();
    expect(within(promptForm as HTMLElement).queryByText('输出定义')).toBeNull();
    expect(within(promptForm as HTMLElement).queryByText('运行保护')).toBeNull();
    expect(within(promptForm as HTMLElement).queryByText('高级 JSON')).toBeNull();
    expect(promptForm?.querySelector('.agent-flow-node-section--configuration')).toBeTruthy();
    expect(
      promptForm?.querySelector('.agent-flow-node-prompt-editor.flow-canvas-not-draggable')
    ).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '提示词模板' })).toBeTruthy();
    await expandSettings(promptForm as HTMLElement);
    expect(within(promptForm as HTMLElement).getByText('输入映射')).toBeTruthy();
    expect(within(promptForm as HTMLElement).getByText('输出定义')).toBeTruthy();
    expect(within(promptForm as HTMLElement).queryByText('运行保护')).toBeNull();
    nodeCards.forEach((card) => {
      expect(card.style.width).toBe(`${FLOWGRAM_NODE_SIZE.width}px`);
      expect(card.style.minHeight).toBe('');
    });
    const catalog = screen.getByRole('region', { name: '节点组件' });
    const toolbar = screen.getByRole('complementary', { name: '画布工具栏' });
    expect(catalog).toBeTruthy();
    expect(toolbar).toBeTruthy();
    const selectMode = within(toolbar).getByRole('button', { name: '选择节点' });
    const panMode = within(toolbar).getByRole('button', { name: '拖拽画布' });
    const interactiveMode = screen.getByLabelText('画布交互模式');
    expect(interactiveMode.textContent).toBe(InteractiveType.PAD);
    expect(selectMode.getAttribute('aria-pressed')).toBe('true');
    expect(panMode.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(panMode);
    await waitFor(() => {
      expect(interactiveMode.textContent).toBe(InteractiveType.MOUSE);
      expect(
        within(toolbar).getByRole('button', { name: '拖拽画布' }).getAttribute('aria-pressed')
      ).toBe('true');
    });
    fireEvent.click(within(toolbar).getByRole('button', { name: '选择节点' }));
    await waitFor(() => {
      expect(interactiveMode.textContent).toBe(InteractiveType.PAD);
      expect(
        within(toolbar).getByRole('button', { name: '选择节点' }).getAttribute('aria-pressed')
      ).toBe('true');
    });
    expect(within(toolbar).getByRole('button', { name: '全屏编辑' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '搜索节点' })).toBeNull();
    expect(within(toolbar).queryByRole('button', { name: '展开节点库' })).toBeNull();

    fireEvent.click(within(catalog).getByRole('button', { name: '展开节点库' }));
    expect(within(catalog).getByRole('textbox', { name: '搜索节点' })).toBeTruthy();
    expect(within(catalog).getByRole('button', { name: '添加智能体调用节点' })).toBeTruthy();
    expect(within(catalog).getByRole('button', { name: '添加插件调用节点' })).toBeTruthy();
    expect(within(catalog).getByRole('button', { name: '添加提示词模板节点' })).toBeTruthy();
    expect(within(catalog).queryByRole('button', { name: '添加数据转换节点' })).toBeNull();
    expect(
      within(catalog).queryByText('单击独立添加，不会自动连线；拖到连线上可直接插入')
    ).toBeNull();
    expect(within(catalog).queryByText('FlowGram 表单与物料')).toBeNull();

    fireEvent.click(within(catalog).getByRole('button', { name: '显示高级节点' }));
    expect(within(catalog).getByRole('button', { name: '添加数据转换节点' })).toBeTruthy();
    fireEvent.click(within(catalog).getByRole('button', { name: '添加数据转换节点' }));
    expect(onAddNode).toHaveBeenCalledWith('Transform');
  });

  it('opens compact material previews away from the neighboring column', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'material-preview-placement',
      name: 'material-preview-placement',
      goal: '两列节点物料都可以稳定悬浮查看',
      sandbox: false
    });
    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const catalog = screen.getByRole('region', { name: '节点组件' });
    const leftMaterial = within(catalog).getByRole('button', { name: '添加输入节点' });
    const rightMaterial = within(catalog).getByRole('button', { name: '添加输出节点' });
    const materialPreviews = () => [
      ...document.querySelectorAll<HTMLElement>('.agent-workbench-material-tooltip-popup')
    ];

    fireEvent.mouseEnter(leftMaterial);
    await waitFor(
      () =>
        expect(
          materialPreviews().some((preview) =>
            preview.classList.contains('ant-tooltip-placement-left')
          )
        ).toBe(true),
      { timeout: 1_000 }
    );
    expect(
      materialPreviews().some((preview) =>
        preview.textContent?.includes('单击独立添加，不会自动连线')
      )
    ).toBe(false);
    fireEvent.mouseLeave(leftMaterial);

    fireEvent.mouseEnter(rightMaterial);
    await waitFor(
      () =>
        expect(
          materialPreviews().some((preview) =>
            preview.classList.contains('ant-tooltip-placement-right')
          )
        ).toBe(true),
      { timeout: 1_000 }
    );
  });

  it('commits a FlowGram-native material drop and inserts it into the nearby serial line', async () => {
    const spec = createInitialWorkflowSpec({
      key: 'native-material-drop',
      name: '原生物料拖拽',
      goal: '拖入节点后立即形成可执行串行路径',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    editor.nodeViews = editor.nodeViews.map((view) =>
      view.nodeId === 'start'
        ? { ...view, x: 0, y: 0 }
        : view.nodeId === 'end'
          ? { ...view, x: 420, y: 0 }
          : view
    );
    const onAlignedDocumentChange = vi.fn();
    const startDragCard = vi
      .spyOn(WorkflowDragService.prototype, 'startDragCard')
      .mockImplementation(async function startDragCard(
        this: WorkflowDragService,
        type,
        _event,
        data
      ) {
        const service = this as unknown as {
          document: {
            createWorkflowNodeByType: (
              nodeType: string,
              position: { x: number; y: number },
              json: typeof data
            ) => ReturnType<WorkflowDragService['startDragCard']> extends Promise<infer T>
              ? T
              : never;
          };
        };
        return service.document.createWorkflowNodeByType(type, { x: 210, y: 24 }, data);
      });

    try {
      render(
        <WorkflowCanvas
          spec={spec}
          editor={editor}
          issues={[]}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onAlignedDocumentChange={onAlignedDocumentChange}
        />
      );

      const catalog = screen.getByRole('region', { name: '节点组件' });
      fireEvent.click(within(catalog).getByRole('button', { name: '展开节点库' }));
      fireEvent.click(within(catalog).getByRole('button', { name: '显示高级节点' }));
      const promptMaterial = screen.getByRole('button', { name: '添加提示词模板节点' });
      fireEvent.mouseDown(promptMaterial, {
        button: 0,
        clientX: 10,
        clientY: 10
      });
      fireEvent.mouseMove(document, {
        clientX: 20,
        clientY: 10
      });

      await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalledTimes(1));
      const next = onAlignedDocumentChange.mock.calls[0]![0];
      const prompt = next.spec.graph.nodes.find(({ kind }: { kind: string }) => kind === 'Prompt');
      if (!prompt) throw new Error('拖拽后缺少提示词节点');
      expect(next.spec.graph.controlEdges).toEqual([
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: prompt.id, port: 'control' }
        },
        {
          from: { nodeId: prompt.id, port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]);
      expect(
        next.editor.nodeViews.find(({ nodeId }: { nodeId: string }) => nodeId === prompt.id)
      ).toMatchObject({
        x: 210,
        y: 24
      });
    } finally {
      startDragCard.mockRestore();
    }
  });

  it('commits a complete branch and join scaffold for a native structured material drop', async () => {
    const spec = createInitialWorkflowSpec({
      key: 'native-branch-drop',
      name: '原生分支拖拽',
      goal: '拖入条件后立即得到完整分支骨架',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    editor.nodeViews = editor.nodeViews.map((view) =>
      view.nodeId === 'start'
        ? { ...view, x: 0, y: 0 }
        : view.nodeId === 'end'
          ? { ...view, x: 420, y: 0 }
          : view
    );
    const onAlignedDocumentChange = vi.fn();
    const startDragCard = vi
      .spyOn(WorkflowDragService.prototype, 'startDragCard')
      .mockImplementation(async function startDragCard(
        this: WorkflowDragService,
        type,
        _event,
        data
      ) {
        const service = this as unknown as {
          document: {
            createWorkflowNodeByType: (
              nodeType: string,
              position: { x: number; y: number },
              json: typeof data
            ) => ReturnType<WorkflowDragService['startDragCard']> extends Promise<infer T>
              ? T
              : never;
          };
        };
        return service.document.createWorkflowNodeByType(type, { x: 210, y: 24 }, data);
      });

    try {
      render(
        <WorkflowCanvas
          spec={spec}
          editor={editor}
          issues={[]}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onAlignedDocumentChange={onAlignedDocumentChange}
        />
      );

      const conditionMaterial = screen.getByRole('button', { name: '添加条件分支节点' });
      fireEvent.mouseDown(conditionMaterial, {
        button: 0,
        clientX: 10,
        clientY: 10
      });
      fireEvent.mouseMove(document, {
        clientX: 20,
        clientY: 10
      });

      await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalledTimes(1));
      const next = onAlignedDocumentChange.mock.calls[0]![0];
      const condition = next.spec.graph.nodes.find(
        ({ kind }: { kind: string }) => kind === 'Condition'
      );
      const join = next.spec.graph.nodes.find(({ kind }: { kind: string }) => kind === 'Join');
      if (!condition || !join) throw new Error('拖拽后缺少条件或汇聚节点');
      expect(next.spec.graph.controlEdges).toEqual([
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: condition.id, port: 'control' }
        },
        {
          from: { nodeId: condition.id, port: 'if' },
          to: { nodeId: join.id, port: 'if' }
        },
        {
          from: { nodeId: condition.id, port: 'else' },
          to: { nodeId: join.id, port: 'else' }
        },
        {
          from: { nodeId: join.id, port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]);
      expect(
        next.editor.nodeViews.find(({ nodeId }: { nodeId: string }) => nodeId === condition.id)
      ).toMatchObject({
        x: 210,
        y: 24
      });
      expect(
        next.editor.nodeViews.find(({ nodeId }: { nodeId: string }) => nodeId === join.id)
      ).toBeTruthy();
    } finally {
      startDragCard.mockRestore();
    }
  });

  it('enters fullscreen and exposes an explicit exit action', async () => {
    const fullscreenElementDescriptor = Object.getOwnPropertyDescriptor(
      document,
      'fullscreenElement'
    );
    const exitFullscreenDescriptor = Object.getOwnPropertyDescriptor(document, 'exitFullscreen');
    const requestFullscreenDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'requestFullscreen'
    );
    let fullscreenElement: Element | null = null;
    const setFullscreenElement = (element: Element | null) => {
      fullscreenElement = element;
    };

    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => fullscreenElement
    });
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: vi.fn(async () => {
        fullscreenElement = null;
        document.dispatchEvent(new Event('fullscreenchange'));
      })
    });
    Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
      configurable: true,
      value: vi.fn(async function requestFullscreen(this: HTMLElement) {
        setFullscreenElement(this);
        document.dispatchEvent(new Event('fullscreenchange'));
      })
    });

    try {
      const spec = createGuidedWorkflowSpec({
        key: 'fullscreen',
        name: 'fullscreen',
        goal: '全屏编辑工作流',
        sandbox: false
      });
      render(
        <WorkflowCanvas
          spec={spec}
          editor={createDefaultEditorDocument(spec.graph)}
          issues={[]}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: '全屏编辑' }));
      await screen.findByRole('button', { name: '退出全屏（Esc）' });
      expect(document.fullscreenElement?.getAttribute('tabindex')).toBe('0');

      setFullscreenElement(null);
      document.dispatchEvent(new Event('fullscreenchange'));
      await waitFor(() => expect(screen.getByRole('button', { name: '全屏编辑' })).toBeTruthy());

      fireEvent.click(screen.getByRole('button', { name: '全屏编辑' }));
      const exit = await screen.findByRole('button', { name: '退出全屏（Esc）' });
      fireEvent.click(exit);
      await waitFor(() => expect(screen.getByRole('button', { name: '全屏编辑' })).toBeTruthy());
      expect(document.fullscreenElement).toBeNull();
    } finally {
      cleanup();
      if (fullscreenElementDescriptor) {
        Object.defineProperty(document, 'fullscreenElement', fullscreenElementDescriptor);
      } else {
        Reflect.deleteProperty(document, 'fullscreenElement');
      }
      if (exitFullscreenDescriptor) {
        Object.defineProperty(document, 'exitFullscreen', exitFullscreenDescriptor);
      } else {
        Reflect.deleteProperty(document, 'exitFullscreen');
      }
      if (requestFullscreenDescriptor) {
        Object.defineProperty(
          HTMLElement.prototype,
          'requestFullscreen',
          requestFullscreenDescriptor
        );
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'requestFullscreen');
      }
    }
  });

  it('offers canonical duplicate and delete actions on editable business nodes', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'node-actions',
      name: 'node-actions',
      goal: '节点高频操作可直接完成',
      sandbox: false
    });
    const onDuplicateNode = vi.fn();
    const onDeleteNodes = vi.fn();
    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDuplicateNode={onDuplicateNode}
        onDeleteNodes={onDeleteNodes}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    expect(screen.queryByRole('button', { name: '复制开始节点' })).toBeNull();
    expect(screen.queryByRole('button', { name: '删除开始节点' })).toBeNull();
    expect(screen.queryByRole('button', { name: '删除结束节点' })).toBeNull();
    const duplicate = screen.getByRole('button', { name: '复制提示词模板节点' });
    const remove = screen.getByRole('button', { name: '删除提示词模板节点' });
    const nodeActions = duplicate.closest('.agent-flow-node-actions');
    expect(nodeActions?.parentElement?.hasAttribute('data-flowgram-node-form')).toBe(true);
    expect(nodeActions?.closest('.agent-flow-node-heading')).toBeNull();
    expect(duplicate.getAttribute('aria-keyshortcuts')).toBe('Control+D Meta+D');
    expect(remove.getAttribute('aria-keyshortcuts')).toBe('Delete Backspace');

    fireEvent.click(duplicate);
    expect(onDuplicateNode).toHaveBeenCalledWith('compose-answer');
    expect(onDeleteNodes).not.toHaveBeenCalled();
  });

  it('offers delete actions for End nodes only when another End node remains', () => {
    const spec = createInitialWorkflowSpec({
      key: 'multiple-end-actions',
      name: 'multiple-end-actions',
      goal: '结束节点可多选保留',
      sandbox: false
    });
    const extraEnd = createCatalogNode('End', 'end-extra');
    spec.graph.nodes.push(extraEnd);
    const onDeleteNodes = vi.fn();

    const { rerender } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={onDeleteNodes}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const endDeleteButtons = screen.getAllByRole('button', { name: '删除结束节点' });
    expect(endDeleteButtons).toHaveLength(2);

    rerender(
      <WorkflowCanvas
        spec={{
          ...spec,
          graph: {
            ...spec.graph,
            nodes: spec.graph.nodes.filter(({ id }) => id !== extraEnd.id)
          }
        }}
        editor={createDefaultEditorDocument({
          ...spec.graph,
          nodes: spec.graph.nodes.filter(({ id }) => id !== extraEnd.id)
        })}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={onDeleteNodes}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    expect(screen.queryByRole('button', { name: '删除结束节点' })).toBeNull();
  });

  it('duplicates the current inline form value before its debounce has flushed', async () => {
    const initialSpec = createGuidedWorkflowSpec({
      key: 'duplicate-pending-form',
      name: 'duplicate-pending-form',
      goal: '复制节点不能丢失正在编辑的表单',
      sandbox: false
    });
    const onAlignedDocumentChange = vi.fn();

    function ControlledCanvas() {
      const [document, setDocument] = useState({
        spec: initialSpec,
        editor: createDefaultEditorDocument(initialSpec.graph)
      });
      return (
        <WorkflowCanvas
          spec={document.spec}
          editor={document.editor}
          issues={[]}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onAlignedDocumentChange={(next) => {
            onAlignedDocumentChange(next);
            setDocument(next);
          }}
        />
      );
    }

    render(
      <App>
        <ControlledCanvas />
      </App>
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开提示词模板节点' }));
    fireEvent.change(screen.getByRole('textbox', { name: '提示词模板' }), {
      target: { value: '复制前尚未刷新的提示词' }
    });
    fireEvent.click(screen.getByRole('button', { name: '复制提示词模板节点' }));

    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalled(), {
      timeout: 2_000
    });
    const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
      { spec: typeof initialSpec } | undefined;
    const promptTemplates = latest?.spec.graph.nodes.flatMap((node) =>
      node.kind === 'Prompt' ? [node.config.prompt.template] : []
    );
    expect(promptTemplates).toEqual(['复制前尚未刷新的提示词', '复制前尚未刷新的提示词']);
  });

  it('copies a connected node group as one subgraph transaction', async () => {
    const initialSpec = createGuidedWorkflowSpec({
      key: 'copy-connected-subgraph',
      name: 'copy-connected-subgraph',
      goal: '复制节点组时保留组内串行关系',
      sandbox: false
    });
    const prompt = initialSpec.graph.nodes.find(({ id }) => id === 'compose-answer');
    const transform = createCatalogNode('Transform', 'format-answer');
    if (!prompt || transform.kind !== 'Transform') {
      throw new Error('fixture requires prompt and transform nodes');
    }
    transform.inputs = [
      {
        name: 'source',
        schemaRef: '#/schemas/Text',
        expression: {
          kind: 'ref',
          ref: { reference: 'compose-answer.text' }
        }
      }
    ];
    transform.config.transform.expression = {
      kind: 'ref',
      ref: { reference: 'compose-answer.text' }
    };
    const endIndex = initialSpec.graph.nodes.findIndex(({ kind }) => kind === 'End');
    initialSpec.graph.nodes.splice(endIndex, 0, transform);
    initialSpec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'compose-answer', port: 'control' }
      },
      {
        from: { nodeId: 'compose-answer', port: 'success' },
        to: { nodeId: 'format-answer', port: 'control' }
      },
      {
        from: { nodeId: 'format-answer', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];
    const initialEditor = createDefaultEditorDocument(initialSpec.graph);
    const onAlignedDocumentChange = vi.fn();

    function ControlledCanvas() {
      const [document, setDocument] = useState({
        spec: initialSpec,
        editor: initialEditor
      });
      return (
        <WorkflowCanvas
          spec={document.spec}
          editor={document.editor}
          issues={[]}
          toolbar={<MultiNodeSelectionProbe nodeIds={['compose-answer', 'format-answer']} />}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onAlignedDocumentChange={(next) => {
            onAlignedDocumentChange(next);
            setDocument(next);
          }}
        />
      );
    }

    const { container } = render(
      <App>
        <ControlledCanvas />
      </App>
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '选择节点组' }));
    const shell = container.querySelector<HTMLElement>('.agent-workbench-design-canvas-shell')!;
    fireEvent.keyDown(shell, { key: 'c', ctrlKey: true });
    expect(onAlignedDocumentChange).not.toHaveBeenCalled();
    fireEvent.keyDown(shell, { key: 'v', ctrlKey: true });

    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalledTimes(1), {
      timeout: 2_000
    });
    const next = onAlignedDocumentChange.mock.calls[0]?.[0] as
      | {
          spec: typeof initialSpec;
          editor: typeof initialEditor;
        }
      | undefined;
    expect(next?.spec.graph.controlEdges).toEqual([
      ...initialSpec.graph.controlEdges,
      {
        from: { nodeId: 'compose-answer-copy', port: 'success' },
        to: { nodeId: 'format-answer-copy', port: 'control' }
      }
    ]);
    const transformCopy = next?.spec.graph.nodes.find(({ id }) => id === 'format-answer-copy');
    expect(transformCopy?.inputs[0]?.expression).toEqual({
      kind: 'ref',
      ref: { reference: 'compose-answer-copy.text' }
    });
    expect(
      transformCopy?.kind === 'Transform' ? transformCopy.config.transform.expression : undefined
    ).toEqual({
      kind: 'ref',
      ref: { reference: 'compose-answer-copy.text' }
    });
    const view = (nodeId: string) =>
      next?.editor.nodeViews.find((candidate) => candidate.nodeId === nodeId);
    expect(view('compose-answer-copy')).toMatchObject({
      x: view('compose-answer')!.x + 48,
      y: view('compose-answer')!.y + 48
    });
    expect(view('format-answer-copy')).toMatchObject({
      x: view('format-answer')!.x + 48,
      y: view('format-answer')!.y + 48
    });
    expect(next?.editor.selectedElementIds).toHaveLength(2);
    expect(next?.editor.selectedElementIds).toEqual(
      expect.arrayContaining(['compose-answer-copy', 'format-answer-copy'])
    );

    fireEvent.keyDown(shell, { key: 'v', ctrlKey: true });
    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalledTimes(2), {
      timeout: 2_000
    });
    const secondPaste = onAlignedDocumentChange.mock.calls[1]?.[0] as
      | {
          spec: typeof initialSpec;
          editor: typeof initialEditor;
        }
      | undefined;
    expect(secondPaste?.spec.graph.controlEdges).toContainEqual({
      from: { nodeId: 'compose-answer-copy-2', port: 'success' },
      to: { nodeId: 'format-answer-copy-2', port: 'control' }
    });
    const secondView = (nodeId: string) =>
      secondPaste?.editor.nodeViews.find((candidate) => candidate.nodeId === nodeId);
    expect(secondView('compose-answer-copy-2')).toMatchObject({
      x: secondView('compose-answer')!.x + 96,
      y: secondView('compose-answer')!.y + 96
    });

    fireEvent.click(screen.getByRole('button', { name: '选择节点组' }));
    fireEvent.keyDown(shell, { key: 'd', ctrlKey: true });
    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalledTimes(3), {
      timeout: 2_000
    });
    const duplicated = onAlignedDocumentChange.mock.calls[2]?.[0] as
      | {
          spec: typeof initialSpec;
          editor: typeof initialEditor;
        }
      | undefined;
    expect(duplicated?.spec.graph.controlEdges).toContainEqual({
      from: { nodeId: 'compose-answer-copy-3', port: 'success' },
      to: { nodeId: 'format-answer-copy-3', port: 'control' }
    });
    const duplicatedView = (nodeId: string) =>
      duplicated?.editor.nodeViews.find((candidate) => candidate.nodeId === nodeId);
    expect(duplicatedView('compose-answer-copy-3')).toMatchObject({
      x: duplicatedView('compose-answer')!.x + 144,
      y: duplicatedView('compose-answer')!.y + 144
    });
  });

  it('keeps canvas shortcuts active after selecting a node with the pointer', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'canvas-shortcuts',
      name: 'canvas-shortcuts',
      goal: '画布选择后可以直接使用删除快捷键',
      sandbox: false
    });
    const onDuplicateNode = vi.fn();
    const onDeleteNodes = vi.fn();
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDuplicateNode={onDuplicateNode}
        onDeleteNodes={onDeleteNodes}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });

    const shell = container.querySelector<HTMLElement>('.agent-workbench-design-canvas-shell')!;
    const promptNode = container
      .querySelector<HTMLElement>('[data-flowgram-node-form="Prompt"]')!
      .closest<HTMLElement>('.agent-design-canvas-node')!;
    fireEvent.pointerDown(promptNode);
    fireEvent.click(promptNode);

    expect(shell.getAttribute('tabindex')).toBe('0');
    expect(document.activeElement).toBe(shell);
    fireEvent.keyDown(shell, { key: 'd', ctrlKey: true });
    expect(onDuplicateNode).toHaveBeenCalledWith('compose-answer');
    fireEvent.keyDown(shell, { key: 'Delete' });
    expect(onDeleteNodes).toHaveBeenCalledWith(['compose-answer']);
  });

  it('restores the persisted FlowGram viewport and reports toolbar zoom changes', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'persisted-viewport',
      name: 'persisted-viewport',
      goal: '重新打开画布时保持用户上次视角',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    editor.viewport = { x: 88, y: 120, zoom: 1.4 };
    const onViewportChange = vi.fn();

    render(
      <WorkflowCanvas
        spec={spec}
        editor={editor}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={onViewportChange}
      />
    );

    expect(
      await screen.findByRole('button', {
        name: '放大画布（当前 140%）'
      })
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '缩小画布（当前 140%）' }));

    await waitFor(() => {
      expect(onViewportChange).toHaveBeenCalled();
      expect(onViewportChange.mock.calls.at(-1)?.[0].zoom).toBeLessThan(1.4);
    });
  });

  it('flushes a pending inline form transaction before canvas undo', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'pending-history',
      name: 'pending-history',
      goal: '撤销前先提交仍在节点表单中的输入',
      sandbox: false
    });
    const transactionOrder: string[] = [];
    const onUndo = vi.fn(() => transactionOrder.push('undo'));
    const onAlignedDocumentChange = vi.fn(() => transactionOrder.push('commit'));
    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
        onUndo={onUndo}
        onAlignedDocumentChange={onAlignedDocumentChange}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开提示词模板节点' }));
    fireEvent.change(screen.getByRole('textbox', { name: '提示词模板' }), {
      target: { value: '这段输入必须先进入 Canonical 草稿' }
    });
    const shell = container.querySelector<HTMLElement>('.agent-workbench-design-canvas-shell')!;
    fireEvent.keyDown(shell, { key: 'z', ctrlKey: true });

    await waitFor(() => expect(onUndo).toHaveBeenCalledTimes(1));
    expect(onAlignedDocumentChange).toHaveBeenCalledTimes(1);
    expect(transactionOrder).toEqual(['commit', 'undo']);
  });

  it('flushes a pending inline form transaction before canvas save', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'pending-save',
      name: 'pending-save',
      goal: '保存前先提交仍在节点表单中的输入',
      sandbox: false
    });
    const transactionOrder: string[] = [];
    const onSave = vi.fn(() => transactionOrder.push('save'));
    const onAlignedDocumentChange = vi.fn(() => transactionOrder.push('commit'));
    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
        onSave={onSave}
        onAlignedDocumentChange={onAlignedDocumentChange}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开提示词模板节点' }));
    const promptEditor = screen.getByRole('textbox', { name: '提示词模板' });
    fireEvent.change(promptEditor, {
      target: { value: '这段输入必须随本次保存进入 Canonical 草稿' }
    });
    fireEvent.keyDown(promptEditor, { key: 's', ctrlKey: true });

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onAlignedDocumentChange).toHaveBeenCalledTimes(1);
    expect(transactionOrder).toEqual(['commit', 'save']);
  });

  it('keeps saved approver IDs out of loading and unavailable directory labels', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'approval-labels',
      name: 'approval-labels',
      goal: 'approval-labels',
      sandbox: false
    });
    const approval = createCatalogNode('HumanApproval', 'approval-labels');
    const approverId = 'usr_private_directory_reference';
    approval.config.humanApproval!.approverUserIds = [approverId];
    spec.graph.nodes.push(approval);
    const editor = createDefaultEditorDocument(spec.graph);
    function Fixture() {
      const [state, setState] = useState<'loading' | 'failed' | 'loaded'>('loading');
      return (
        <>
          <button onClick={() => setState('failed')}>目录失败</button>
          <button onClick={() => setState('loaded')}>目录恢复</button>
          <WorkflowCanvas
            spec={spec}
            editor={editor}
            issues={[]}
            resources={{
              models: [],
              membersLoading: state === 'loading',
              members:
                state === 'loaded'
                  ? [
                      {
                        id: approverId,
                        displayName: '审批同事',
                        email: 'review@example.com',
                        status: 'active'
                      }
                    ]
                  : []
            }}
            onAddNode={() => undefined}
            onSelect={() => undefined}
            onDeleteNodes={() => undefined}
            onDeleteEdges={() => undefined}
            onViewportChange={() => undefined}
          />
        </>
      );
    }
    const { container } = render(<Fixture />);
    fireEvent.click(screen.getByRole('button', { name: '展开人工审批节点' }));
    expect(screen.getByText('正在读取审批人…')).toBeTruthy();
    expect(container.textContent).not.toContain(approverId);
    expect(container.querySelector(`[title="${approverId}"]`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '目录失败' }));
    await waitFor(() => expect(screen.getByText('审批人信息不可用')).toBeTruthy());
    expect(container.textContent).not.toContain(approverId);
    fireEvent.click(screen.getByRole('button', { name: '目录恢复' }));
    await waitFor(() => expect(screen.getByText('审批同事 · review@example.com')).toBeTruthy());
    expect(approval.config.humanApproval!.approverUserIds).toEqual([approverId]);
  });

  it('renders materially different forms for representative node families', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'semantic-forms',
      name: 'semantic-forms',
      goal: 'semantic-forms',
      sandbox: false
    });
    spec.graph.nodes.push(
      createCatalogNode('ModelCall', 'model-form'),
      createCatalogNode('Condition', 'condition-form'),
      createCatalogNode('Wait', 'wait-form'),
      createCatalogNode('HumanApproval', 'approval-form')
    );
    const end = spec.graph.nodes.find(({ kind }) => kind === 'End');
    if (!end) throw new Error('fixture requires end node');

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const forms = ['Prompt', 'ModelCall', 'Condition', 'Wait', 'HumanApproval'].map((kind) => {
      const form = container.querySelector<HTMLElement>(`[data-flowgram-node-form="${kind}"]`);
      expect(form).toBeTruthy();
      const button = within(form as HTMLElement).getByRole('button', { name: /展开.+节点/ });
      fireEvent.click(button);
      return form as HTMLElement;
    });

    expect(
      new Set(
        forms.map(
          (form) =>
            form.querySelector<HTMLElement>('[data-node-form-signature]')?.dataset.nodeFormSignature
        )
      ).size
    ).toBe(5);

    const [promptForm, modelForm, conditionForm, waitForm, approvalForm] = forms;
    expect(within(promptForm).getByRole('textbox', { name: '提示词模板' })).toBeTruthy();
    expect(within(modelForm).getByRole('textbox', { name: '这一步要做什么' })).toBeTruthy();
    expect(within(modelForm).getByRole('combobox', { name: '使用哪个模型' })).toBeTruthy();
    expect(within(modelForm).queryByRole('button', { name: '展开生成偏好' })).toBeNull();
    expect(within(modelForm).queryByRole('combobox', { name: '回答风格' })).toBeNull();
    expect(within(modelForm).queryByRole('combobox', { name: '回答长度' })).toBeNull();
    expect(within(modelForm).queryByRole('spinbutton', { name: '温度' })).toBeNull();
    expect(within(modelForm).queryByText('Top P')).toBeNull();
    expect(within(modelForm).queryByText('最大输出')).toBeNull();
    expect(within(modelForm).queryByText('输入映射')).toBeNull();
    expect(within(modelForm).queryByText('输出定义')).toBeNull();
    expect(within(modelForm).queryByText('运行保护')).toBeNull();
    expect(within(modelForm).queryByText('高级 JSON')).toBeNull();
    await expandSettings(modelForm);
    expect(within(modelForm).queryByText('生成偏好')).toBeNull();
    expect(within(modelForm).queryByRole('combobox', { name: '回答风格' })).toBeNull();
    expect(within(modelForm).queryByRole('combobox', { name: '回答长度' })).toBeNull();
    expect(within(modelForm).queryByRole('spinbutton', { name: '温度' })).toBeNull();
    expect(within(modelForm).queryByText('Top P')).toBeNull();
    expect(within(modelForm).queryByText('最大输出')).toBeNull();
    expect(within(modelForm).getByText('输入映射')).toBeTruthy();
    expect(within(modelForm).getByText('输出定义')).toBeTruthy();
    expect(within(modelForm).queryByText('运行保护')).toBeNull();
    expect(within(conditionForm).getByRole('button', { name: '添加条件分支' })).toBeTruthy();
    expect(
      (within(conditionForm).getByRole('textbox', { name: '分支名称' }) as HTMLInputElement).value
    ).toBe('if');
    expect(within(conditionForm).getByText('按顺序匹配')).toBeTruthy();
    const defaultBranch = within(conditionForm).getByRole('region', { name: '默认分支' });
    expect(within(defaultBranch).getByText('否则')).toBeTruthy();
    expect(within(conditionForm).queryByRole('combobox', { name: '判断关系' })).toBeNull();
    expect(within(waitForm).getByRole('spinbutton', { name: '等待时长' })).toBeTruthy();
    expect(within(waitForm).getByRole('combobox', { name: '等待时长单位' })).toBeTruthy();
    expect(within(waitForm).getByText('分钟')).toBeTruthy();
    expect(within(waitForm).getAllByRole('spinbutton')).toHaveLength(1);
    expect(within(waitForm).queryByRole('spinbutton', { name: '最长等待' })).toBeNull();
    expect(within(waitForm).queryByText('运行保护')).toBeNull();
    await expandSettings(waitForm);
    expect(within(waitForm).getByRole('spinbutton', { name: '最长等待' })).toBeTruthy();
    expect(within(waitForm).getByText('超过后进入超时分支')).toBeTruthy();
    expect(within(waitForm).queryByText('输出定义')).toBeNull();
    expect(within(waitForm).queryByText('运行保护')).toBeNull();
    expect(within(approvalForm).getByText('租户默认审批策略')).toBeTruthy();
    expect(within(approvalForm).getByRole('combobox', { name: '审批人' })).toBeTruthy();
    expect(within(approvalForm).queryByText(/审批人按节点配置/)).toBeNull();
    expect(within(approvalForm).queryByRole('textbox', { name: '审批策略' })).toBeNull();
    expect(within(approvalForm).queryByText(/policy:\/\//)).toBeNull();
    expect(within(approvalForm).getByText('0 输出')).toBeTruthy();

    const startForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="Start"]');
    expect(startForm).toBeTruthy();
    fireEvent.click(within(startForm as HTMLElement).getByRole('button', { name: '展开开始节点' }));
    expect(within(startForm as HTMLElement).getByText('触发输出')).toBeTruthy();
    expect(within(startForm as HTMLElement).queryByRole('button', { name: '添加输出' })).toBeNull();
    expect(within(startForm as HTMLElement).getByText('Request')).toBeTruthy();
    expect(within(startForm as HTMLElement).queryByText('运行保护')).toBeNull();
    expect(within(startForm as HTMLElement).queryByLabelText('展开更多设置')).toBeNull();
    expect(startForm?.querySelector('[data-node-form-signature]')).toBeNull();

    const endForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="End"]');
    expect(endForm).toBeTruthy();
    fireEvent.click(within(endForm as HTMLElement).getByRole('button', { name: '展开结束节点' }));
    expect(
      within(endForm as HTMLElement).getAllByRole('combobox', { name: '返回结果类型' })
    ).toHaveLength(1);
    expect(within(endForm as HTMLElement).getByText('数据结构')).toBeTruthy();
    expect(within(endForm as HTMLElement).getByText('Response')).toBeTruthy();
    expect(within(endForm as HTMLElement).queryByText('Schema 引用')).toBeNull();
    expect(
      within(endForm as HTMLElement).queryByRole('textbox', { name: 'FlowGram JSON 编辑器' })
    ).toBeNull();
    fireEvent.click(
      within(endForm as HTMLElement).getByRole('button', {
        name: '编辑返回结果高级表达式'
      })
    );
    const outputEditor = within(endForm as HTMLElement).getByRole('textbox', {
      name: 'FlowGram JSON 编辑器'
    }) as HTMLTextAreaElement;
    expect(JSON.parse(outputEditor.value)).toEqual(end.inputs[0].expression);
    expect(within(endForm as HTMLElement).queryByRole('button', { name: '添加输入' })).toBeNull();
    expect(
      within(endForm as HTMLElement).queryByRole('button', { name: '展开数据设置' })
    ).toBeNull();
  }, 20_000);

  it('opens the end panel without crashing when the variable scope is unavailable', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'end-without-scope',
      name: 'end-without-scope',
      goal: 'end-without-scope',
      sandbox: false
    });

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const endForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="End"]');
    expect(endForm).toBeTruthy();
    expect(() => {
      fireEvent.click(within(endForm as HTMLElement).getByRole('button', { name: '展开结束节点' }));
    }).not.toThrow();
    expect(
      within(endForm as HTMLElement).getByRole('button', {
        name: '编辑返回结果高级表达式'
      })
    ).toBeTruthy();
  });

  it('keeps imported low-level tool loops editable without offering them as new materials', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'legacy-tool-loop-form',
      name: 'legacy-tool-loop-form',
      goal: 'legacy-tool-loop-form',
      sandbox: false
    });
    spec.graph.nodes.push(createCatalogNode('ToolLoop', 'legacy-tool-loop'));

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const form = container.querySelector<HTMLElement>('[data-flowgram-node-form="ToolLoop"]');
    expect(form).toBeTruthy();
    fireEvent.click(within(form as HTMLElement).getByRole('button', { name: '展开工具循环节点' }));

    expect(
      within(form as HTMLElement).queryByRole('spinbutton', { name: '最大工具轮次' })
    ).toBeNull();
    expect(within(form as HTMLElement).getByText('工具调用表达式')).toBeTruthy();
    expect(canvasCatalogMaterials.some(({ kind }) => kind === 'ToolLoop')).toBe(false);
  });

  it('shows only loop settings that the sequential runtime actually honors', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'sequential-loop-form',
      name: 'sequential-loop-form',
      goal: 'sequential-loop-form',
      sandbox: false
    });
    spec.graph.nodes.push(createCatalogNode('Loop', 'loop-form'));

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const loopForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="Loop"]');
    expect(loopForm).toBeTruthy();
    fireEvent.click(
      within(loopForm as HTMLElement).getByRole('button', {
        name: '展开循环节点'
      })
    );
    expect(
      within(loopForm as HTMLElement).queryByRole('spinbutton', {
        name: '最多处理多少项'
      })
    ).toBeNull();
    await expandSettings(loopForm as HTMLElement);
    expect(
      within(loopForm as HTMLElement).getByRole('textbox', {
        name: '当前项变量名'
      })
    ).toBeTruthy();
    expect(
      within(loopForm as HTMLElement).queryByRole('spinbutton', {
        name: '并发数'
      })
    ).toBeNull();
    expect(within(loopForm as HTMLElement).queryByText('迭代项键')).toBeNull();
  });

  it('uses executable node-specific forms instead of internal identifiers', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'resource-forms',
      name: 'resource-forms',
      goal: 'resource-forms',
      sandbox: false
    });
    spec.graph.nodes.push(
      createCatalogNode('AgentCall', 'child-agent'),
      createCatalogNode('ArtifactExecution', 'sandbox-task'),
      createCatalogNode('PluginCall', 'plugin-call'),
      createCatalogNode('KnowledgeRetrieve', 'knowledge-retrieve'),
      createCatalogNode('MemoryRead', 'memory-read'),
      createCatalogNode('MemoryWrite', 'memory-write'),
      createCatalogNode('Parallel', 'parallel-form'),
      createCatalogNode('Join', 'join-form'),
      createCatalogNode('Compensate', 'compensate-form'),
      createCatalogNode('IntentDetector', 'intent-form')
    );
    spec.graph.nodes.find(({ id }) => id === 'child-agent')!.displayName = '生成客服答复';
    spec.graph.nodes.find(({ id }) => id === 'parallel-form')!.displayName = '并行检索资料';
    spec.graph.nodes.find(({ id }) => id === 'join-form')!.displayName = '合并检索结果';

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        resources={{
          models: [],
          agentRevisions: [
            {
              revisionId: 'revision-support-v3',
              revisionDigest: `sha256:${'a'.repeat(64)}`,
              agentId: 'support-agent',
              agentName: '客服执行任务的智能体',
              releaseChannel: 'stable'
            }
          ],
          plugins: [
            {
              bindingId: 'plugin-search-connector',
              dependencyId: 'search-connector',
              projectId: 'Search Connector',
              name: '搜索连接器',
              description: '查询外部信息',
              kind: 'plugin',
              operations: ['invoke'],
              revisionDigest: `sha256:${'b'.repeat(64)}`
            }
          ],
          nodes: spec.graph.nodes
        }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const memoryReadForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="MemoryRead"]'
    );
    const memoryWriteForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="MemoryWrite"]'
    );
    const compensateForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="Compensate"]'
    );
    const parallelForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="Parallel"]'
    );
    const joinForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="Join"]');
    const agentCallForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="AgentCall"]'
    );
    const artifactExecutionForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="ArtifactExecution"]'
    );
    const pluginCallForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="PluginCall"]'
    );
    const knowledgeRetrieveForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="KnowledgeRetrieve"]'
    );
    const intentDetectorForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="IntentDetector"]'
    );
    expect(memoryReadForm).toBeTruthy();
    expect(memoryWriteForm).toBeTruthy();
    expect(parallelForm).toBeTruthy();
    expect(joinForm).toBeTruthy();
    expect(compensateForm).toBeTruthy();
    expect(agentCallForm).toBeTruthy();
    expect(artifactExecutionForm).toBeTruthy();
    expect(pluginCallForm).toBeTruthy();
    expect(knowledgeRetrieveForm).toBeTruthy();
    expect(intentDetectorForm).toBeTruthy();

    for (const form of [
      memoryReadForm,
      memoryWriteForm,
      parallelForm,
      joinForm,
      compensateForm,
      agentCallForm,
      artifactExecutionForm,
      pluginCallForm,
      knowledgeRetrieveForm,
      intentDetectorForm
    ]) {
      fireEvent.click(
        within(form as HTMLElement).getByRole('button', {
          name: /展开.+节点/
        })
      );
    }

    expect(within(memoryReadForm as HTMLElement).getByText('当前运行会话')).toBeTruthy();
    expect(
      within(memoryReadForm as HTMLElement).getByRole('combobox', {
        name: '查询内容类型'
      })
    ).toBeTruthy();
    expect(
      (
        within(memoryReadForm as HTMLElement).getByRole('spinbutton', {
          name: '召回数量'
        }) as HTMLInputElement
      ).value
    ).toBe('5');
    expect(within(memoryWriteForm as HTMLElement).getByText('当前运行会话')).toBeTruthy();
    expect(within(memoryWriteForm as HTMLElement).getByText('用户')).toBeTruthy();
    expect(
      within(memoryWriteForm as HTMLElement).getByRole('combobox', {
        name: '记忆内容类型'
      })
    ).toBeTruthy();
    expect(
      within(parallelForm as HTMLElement).getByRole('combobox', { name: '结果汇聚到' })
    ).toBeTruthy();
    expect(
      within(joinForm as HTMLElement).getByRole('combobox', { name: '分支来源' })
    ).toBeTruthy();
    expect(
      within(compensateForm as HTMLElement).getByRole('combobox', {
        name: '需要撤销的步骤'
      })
    ).toBeTruthy();
    const joinTargetSelect = within(parallelForm as HTMLElement).getByRole('combobox', {
      name: '结果汇聚到'
    });
    fireEvent.mouseDown(joinTargetSelect);
    const joinTargetOptions = document.getElementById(
      joinTargetSelect.getAttribute('aria-controls') ?? ''
    );
    expect(joinTargetOptions).toBeTruthy();
    const joinTargetOption = within(joinTargetOptions as HTMLElement).getByRole('option', {
      name: '合并检索结果'
    });
    expect(joinTargetOption).toBeTruthy();
    expect(
      within(joinTargetOptions as HTMLElement).queryByRole('option', {
        name: /join-form/
      })
    ).toBeNull();
    fireEvent.click(joinTargetOption);

    const branchSourceSelect = within(joinForm as HTMLElement).getByRole('combobox', {
      name: '分支来源'
    });
    fireEvent.mouseDown(branchSourceSelect);
    const branchSourceOptions = document.getElementById(
      branchSourceSelect.getAttribute('aria-controls') ?? ''
    );
    expect(branchSourceOptions).toBeTruthy();
    const branchSourceOption = screen.getByRole('option', {
      name: '并行检索资料'
    });
    expect(branchSourceOption).toBeTruthy();
    expect(
      screen.queryByRole('option', {
        name: /parallel-form/
      })
    ).toBeNull();
    fireEvent.click(branchSourceOption);

    const compensationTargetSelect = within(compensateForm as HTMLElement).getByRole('combobox', {
      name: '需要撤销的步骤'
    });
    fireEvent.mouseDown(compensationTargetSelect);
    const compensationTargetOptions = document.getElementById(
      compensationTargetSelect.getAttribute('aria-controls') ?? ''
    );
    expect(compensationTargetOptions).toBeTruthy();
    const compensationTargetOption = screen.getByRole('option', {
      name: '生成客服答复'
    });
    expect(compensationTargetOption).toBeTruthy();
    expect(
      screen.queryByRole('option', {
        name: /child-agent/
      })
    ).toBeNull();
    fireEvent.click(compensationTargetOption);
    expect(
      within(intentDetectorForm as HTMLElement).getByRole('combobox', {
        name: '使用哪个模型识别意图'
      })
    ).toBeTruthy();
    expect(
      within(intentDetectorForm as HTMLElement).getAllByRole('textbox', { name: '意图名称' })
    ).toHaveLength(2);
    const intentFallback = within(intentDetectorForm as HTMLElement).getByRole('region', {
      name: '未识别分支'
    });
    expect(intentFallback).toBeTruthy();
    expect(within(intentFallback).getByText('未识别时进入')).toBeTruthy();
    expect(within(intentFallback).getByText('其他')).toBeTruthy();
    expect(
      within(agentCallForm as HTMLElement).getByRole('combobox', { name: '智能体' })
    ).toBeTruthy();
    expect(
      within(artifactExecutionForm as HTMLElement).getByRole('combobox', { name: '执行服务' })
    ).toBeTruthy();
    expect(
      within(pluginCallForm as HTMLElement).getByRole('combobox', { name: '插件' })
    ).toBeTruthy();
    expect(
      within(knowledgeRetrieveForm as HTMLElement).getByRole('combobox', {
        name: '知识插件'
      })
    ).toBeTruthy();
    expect(
      within(knowledgeRetrieveForm as HTMLElement).queryByRole('combobox', {
        name: '要查找的内容类型'
      })
    ).toBeNull();
    expect(
      within(knowledgeRetrieveForm as HTMLElement).queryByText('按问题查找相关内容')
    ).toBeNull();
    expect(
      within(pluginCallForm as HTMLElement).queryByText(
        '未设置参数时，会把上一步的完整输出交给所选插件。'
      )
    ).toBeNull();
    expect(
      within(memoryReadForm as HTMLElement).queryByRole('combobox', { name: '状态槽' })
    ).toBeNull();
    expect(
      within(compensateForm as HTMLElement).queryByRole('textbox', {
        name: '需要撤销的步骤'
      })
    ).toBeNull();
    expect(
      within(parallelForm as HTMLElement).queryByRole('textbox', { name: '结果汇聚到' })
    ).toBeNull();
    expect(within(joinForm as HTMLElement).queryByRole('textbox', { name: '并行来源' })).toBeNull();
    expect(
      within(agentCallForm as HTMLElement).queryByRole('textbox', { name: '智能体' })
    ).toBeNull();
    expect(
      within(artifactExecutionForm as HTMLElement).queryByRole('textbox', { name: '执行服务' })
    ).toBeNull();
    expect(
      within(pluginCallForm as HTMLElement).queryByRole('textbox', { name: '插件' })
    ).toBeNull();
    expect(
      within(knowledgeRetrieveForm as HTMLElement).queryByRole('textbox', {
        name: '知识插件'
      })
    ).toBeNull();
    expect(within(memoryReadForm as HTMLElement).queryByText('平台会话记忆')).toBeNull();
    expect(within(compensateForm as HTMLElement).getByText('选择节点')).toBeTruthy();
    expect(within(agentCallForm as HTMLElement).getByText('选择已发布智能体')).toBeTruthy();
    expect(
      within(artifactExecutionForm as HTMLElement).getByText('选择已验证的执行服务')
    ).toBeTruthy();
    expect(within(pluginCallForm as HTMLElement).getByText('选择插件或技能')).toBeTruthy();
    expect(within(knowledgeRetrieveForm as HTMLElement).getByText('选择插件或技能')).toBeTruthy();
    expect(within(memoryReadForm as HTMLElement).queryByText(/state-unresolved/)).toBeNull();
    expect(within(parallelForm as HTMLElement).queryByText(/join-unresolved/)).toBeNull();
    expect(within(joinForm as HTMLElement).queryByText(/parallel-unresolved/)).toBeNull();
    expect(within(compensateForm as HTMLElement).queryByText(/node-unresolved/)).toBeNull();
    expect(within(agentCallForm as HTMLElement).queryByText(/agent-unresolved/)).toBeNull();
    expect(
      within(artifactExecutionForm as HTMLElement).queryByText(/artifact-unresolved/)
    ).toBeNull();
    expect(within(pluginCallForm as HTMLElement).queryByText(/plugin-unresolved/)).toBeNull();
    expect(
      within(knowledgeRetrieveForm as HTMLElement).queryByText(/knowledge-unresolved/)
    ).toBeNull();
    expect(within(pluginCallForm as HTMLElement).queryByText('操作')).toBeNull();
    expect(within(knowledgeRetrieveForm as HTMLElement).queryByText('检索操作')).toBeNull();
  }, 20_000);

  it('places session-memory requirements on the fields the user can fix', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'memory-inline-guidance',
      name: 'memory-inline-guidance',
      goal: 'memory-inline-guidance',
      sandbox: false
    });
    spec.graph.nodes.push(
      createCatalogNode('MemoryRead', 'memory-read'),
      createCatalogNode('MemoryWrite', 'memory-write')
    );

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={validateWorkflowSpecDraft(spec).issues}
        resources={{ models: [], nodes: spec.graph.nodes }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const memoryReadForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="MemoryRead"]'
    )!;
    const memoryWriteForm = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="MemoryWrite"]'
    )!;
    fireEvent.click(
      within(memoryReadForm).getByRole('button', {
        name: '展开召回会话记忆节点'
      })
    );
    fireEvent.click(
      within(memoryWriteForm).getByRole('button', {
        name: '展开写入会话记忆节点'
      })
    );

    const queryField = memoryReadForm.querySelector<HTMLElement>(
      '[data-workflow-validation-reason="memory_query_required"]'
    );
    const contentField = memoryWriteForm.querySelector<HTMLElement>(
      '[data-workflow-validation-reason="memory_content_required"]'
    );
    expect(queryField).toBeTruthy();
    expect(contentField).toBeTruthy();
    expect(
      within(queryField as HTMLElement).getByText('选择一个上游文本，或填写这次要查找的内容。')
    ).toBeTruthy();
    expect(
      within(contentField as HTMLElement).getByText(
        '选择一个上游文本，或填写要保存到会话记忆的内容。'
      )
    ).toBeTruthy();
    expect(within(memoryReadForm).queryByText(/\bquery\b/)).toBeNull();
    expect(within(memoryWriteForm).queryByText(/\bcontent\b/)).toBeNull();
  });

  it('places the knowledge source requirement on the knowledge-base selector', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'knowledge-inline-guidance',
      name: 'knowledge-inline-guidance',
      goal: 'knowledge-inline-guidance',
      sandbox: false
    });
    spec.graph.nodes.push(createCatalogNode('KnowledgeRetrieve', 'knowledge-retrieve'));

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={validateWorkflowSpecDraft(spec).issues}
        resources={{ models: [], nodes: spec.graph.nodes }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const form = container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="KnowledgeRetrieve"]'
    )!;
    fireEvent.click(
      within(form).getByRole('button', {
        name: '展开知识检索节点'
      })
    );

    const sourceField = form.querySelector<HTMLElement>(
      '[data-workflow-validation-reason="knowledge_source_required"]'
    );
    expect(sourceField).toBeTruthy();
    expect(
      within(sourceField as HTMLElement).getByText('先选择一个可用的知识检索插件。')
    ).toBeTruthy();
    expect(within(form).queryByText(/\bquery\b/)).toBeNull();
  });

  it('offers real operations for plugin calls while keeping knowledge retrieval constrained', async () => {
    const renderOperationCanvas = () => {
      const spec = createGuidedWorkflowSpec({
        key: 'plugin-operation-filter',
        name: 'plugin-operation-filter',
        goal: '插件选择必须与真实操作匹配',
        sandbox: false
      });
      const pluginCall = createCatalogNode('PluginCall', 'plugin-call');
      const knowledgeRetrieve = createCatalogNode('KnowledgeRetrieve', 'knowledge-retrieve');
      if (pluginCall.kind !== 'PluginCall') throw new Error('fixture requires plugin');
      if (knowledgeRetrieve.kind !== 'KnowledgeRetrieve') {
        throw new Error('fixture requires knowledge retrieval');
      }
      pluginCall.config.pluginCall = {
        pluginBindingId: 'plugin-retrieve',
        operation: 'retrieve'
      };
      knowledgeRetrieve.config.knowledgeRetrieve = {
        pluginBindingId: 'plugin-retrieve',
        operation: 'retrieve'
      };
      spec.graph.nodes.push(pluginCall, knowledgeRetrieve);
      return render(
        <WorkflowCanvas
          spec={spec}
          editor={createDefaultEditorDocument(spec.graph)}
          issues={[]}
          resources={{
            models: [],
            plugins: [
              {
                bindingId: 'plugin-invoke',
                dependencyId: 'invoke',
                projectId: 'invoke',
                name: '通用调用插件',
                description: '执行通用操作',
                kind: 'plugin',
                operations: ['invoke'],
                revisionDigest: `sha256:${'a'.repeat(64)}`
              },
              {
                bindingId: 'plugin-retrieve',
                dependencyId: 'retrieve',
                projectId: 'retrieve',
                name: '知识检索插件',
                description: '检索知识',
                kind: 'plugin',
                operations: ['retrieve'],
                revisionDigest: `sha256:${'b'.repeat(64)}`
              }
            ]
          }}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
        />
      );
    };

    const pluginCanvas = renderOperationCanvas();
    const pluginForm = pluginCanvas.container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="PluginCall"]'
    )!;
    fireEvent.click(
      within(pluginForm).getByRole('button', {
        name: '展开插件调用节点'
      })
    );
    const pluginSelect = within(pluginForm).getByRole('combobox', { name: '插件' });
    fireEvent.mouseDown(pluginSelect);
    const pluginOptions = document.getElementById(pluginSelect.getAttribute('aria-controls') ?? '');
    expect(pluginOptions).toBeTruthy();
    expect(
      within(pluginOptions as HTMLElement).getByRole('option', { name: /通用调用插件/ })
    ).toBeTruthy();
    expect(
      within(pluginOptions as HTMLElement).getByRole('option', { name: /知识检索插件/ })
    ).toBeTruthy();
    const operationSelect = within(pluginForm).getByRole('combobox', {
      name: '执行操作'
    });
    expect(operationSelect.hasAttribute('disabled')).toBe(false);
    fireEvent.keyDown(pluginSelect, { key: 'Escape', code: 'Escape' });
    fireEvent.mouseDown(operationSelect);
    await waitFor(() =>
      expect(
        screen.getByRole('option', {
          name: /知识检索 · retrieve/
        })
      ).toBeTruthy()
    );
    cleanup();

    const knowledgeCanvas = renderOperationCanvas();
    const knowledgeForm = knowledgeCanvas.container.querySelector<HTMLElement>(
      '[data-flowgram-node-form="KnowledgeRetrieve"]'
    )!;
    fireEvent.click(
      within(knowledgeForm).getByRole('button', {
        name: '展开知识检索节点'
      })
    );
    const knowledgeSelect = within(knowledgeForm).getByRole('combobox', { name: '知识插件' });
    fireEvent.mouseDown(knowledgeSelect);
    const knowledgeOptions = document.getElementById(
      knowledgeSelect.getAttribute('aria-controls') ?? ''
    );
    expect(knowledgeOptions).toBeTruthy();
    await waitFor(() => {
      expect(
        within(knowledgeOptions as HTMLElement).getByRole('option', { name: /知识检索插件/ })
      ).toBeTruthy();
      expect(
        within(knowledgeOptions as HTMLElement).queryByRole('option', { name: /通用调用插件/ })
      ).toBeNull();
    });
  });

  it('offers executable next steps when selectable resources are empty', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'empty-resource-actions',
      name: 'empty-resource-actions',
      goal: 'empty-resource-actions',
      sandbox: false
    });
    spec.graph.nodes.push(
      createCatalogNode('ModelCall', 'model-empty'),
      createCatalogNode('AgentCall', 'agent-empty'),
      createCatalogNode('PluginCall', 'plugin-empty'),
      createCatalogNode('KnowledgeRetrieve', 'knowledge-empty')
    );

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        resources={{
          models: [],
          agentRevisions: [],
          plugins: [],
          managementUrls: {
            models: '/tenant/models?tid=tenant-1',
            agents: '/tenant/agent?tid=tenant-1',
            plugins: '/tenant/plugins?tid=tenant-1',
            skills: '/tenant/skills?tid=tenant-1'
          }
        }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const resourceForms = new Map<string, HTMLElement>();
    for (const kind of ['ModelCall', 'AgentCall', 'PluginCall', 'KnowledgeRetrieve']) {
      const form = container.querySelector<HTMLElement>(`[data-flowgram-node-form="${kind}"]`);
      expect(form).toBeTruthy();
      resourceForms.set(kind, form as HTMLElement);
      fireEvent.click(
        within(form as HTMLElement).getByRole('button', {
          name: /展开.+节点/
        })
      );
    }

    const modelForm = resourceForms.get('ModelCall')!;
    const agentForm = resourceForms.get('AgentCall')!;
    const pluginForm = resourceForms.get('PluginCall')!;
    const knowledgeForm = resourceForms.get('KnowledgeRetrieve')!;
    expect(within(modelForm).getByRole('link', { name: '去授权模型' }).getAttribute('href')).toBe(
      '/tenant/models?tid=tenant-1'
    );
    expect(within(agentForm).getByRole('link', { name: '去发布智能体' }).getAttribute('href')).toBe(
      '/tenant/agent?tid=tenant-1'
    );
    expect(within(pluginForm).getByRole('link', { name: '管理插件' })).toBeTruthy();
    expect(within(pluginForm).getByRole('link', { name: '管理技能' })).toBeTruthy();
    expect(within(knowledgeForm).getByRole('link', { name: '管理插件' })).toBeTruthy();
    expect(within(knowledgeForm).getByRole('link', { name: '管理技能' })).toBeTruthy();
    for (const link of [...resourceForms.values()].flatMap((form) => [
      ...form.querySelectorAll<HTMLAnchorElement>('a')
    ])) {
      expect(link.getAttribute('target')).toBe('_blank');
    }
    // This flow opens and verifies four complete node forms.
  }, 30_000);

  it('keeps partial resource failures visible and retryable inside node forms', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'resource-retry',
      name: 'resource-retry',
      goal: 'resource-retry',
      sandbox: false
    });
    spec.graph.nodes.push(
      createCatalogNode('ModelCall', 'model-retry'),
      createCatalogNode('AgentCall', 'agent-retry'),
      createCatalogNode('PluginCall', 'plugin-retry')
    );
    const onRetryModels = vi.fn();
    const onRetryPlugins = vi.fn();
    const onRetryAgentRevisions = vi.fn();

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        resources={{
          models: [],
          modelsError: '模型列表加载失败，请重试',
          onRetryModels,
          agentRevisions: [],
          agentRevisionsError: '已发布智能体加载失败，请重试',
          onRetryAgentRevisions,
          plugins: [
            {
              bindingId: 'plugin-search',
              dependencyId: 'search',
              projectId: 'search',
              name: '搜索插件',
              description: '搜索外部资料',
              kind: 'plugin',
              operations: ['invoke'],
              revisionDigest: `sha256:${'b'.repeat(64)}`
            }
          ],
          pluginsError: '部分插件加载失败，列表可能不完整',
          onRetryPlugins
        }}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    const formFor = (kind: string) => {
      const form = container.querySelector<HTMLElement>(`[data-flowgram-node-form="${kind}"]`);
      expect(form).toBeTruthy();
      fireEvent.click(
        within(form as HTMLElement).getByRole('button', {
          name: /展开.+节点/
        })
      );
      return form as HTMLElement;
    };
    const modelForm = formFor('ModelCall');
    const agentCallForm = formFor('AgentCall');
    const pluginForm = formFor('PluginCall');

    expect(within(modelForm).getByText('模型列表加载失败，请重试')).toBeTruthy();
    fireEvent.click(within(modelForm).getByRole('button', { name: '重新加载模型' }));
    expect(onRetryModels).toHaveBeenCalledTimes(1);

    expect(within(agentCallForm).getByText('已发布智能体加载失败，请重试')).toBeTruthy();
    fireEvent.click(within(agentCallForm).getByRole('button', { name: '重新加载智能体' }));
    expect(onRetryAgentRevisions).toHaveBeenCalledTimes(1);

    expect(within(pluginForm).getByText('部分插件加载失败，列表可能不完整')).toBeTruthy();
    fireEvent.click(within(pluginForm).getByRole('button', { name: '重新加载插件' }));
    expect(onRetryPlugins).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('persists inline form changes through the FlowGram document', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'inline-form',
      name: 'inline-form',
      goal: '原始提示词',
      sandbox: false
    });
    const onAlignedDocumentChange = vi.fn();

    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
        onAlignedDocumentChange={onAlignedDocumentChange}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开提示词模板节点' }));
    fireEvent.change(screen.getByRole('textbox', { name: '提示词模板' }), {
      target: { value: '直接在节点内编辑' }
    });

    await waitFor(
      () => {
        const calls = onAlignedDocumentChange.mock.calls;
        expect(calls.length).toBeGreaterThan(0);
        const latest = calls.at(-1)?.[0] as { spec: typeof spec };
        const prompt = latest.spec.graph.nodes.find(({ kind }) => kind === 'Prompt');
        expect(prompt?.kind === 'Prompt' ? prompt.config.prompt.template : undefined).toBe(
          '直接在节点内编辑'
        );
      },
      { timeout: 2_000 }
    );
  });

  it('keeps the active form control mounted when a controlled edit is accepted', async () => {
    const initialSpec = createGuidedWorkflowSpec({
      key: 'controlled-inline-form',
      name: 'controlled-inline-form',
      goal: '连续输入不应被整图重载',
      sandbox: false
    });
    const initialEditor = createDefaultEditorDocument(initialSpec.graph);
    const onAlignedDocumentChange = vi.fn();
    let operationReload: MockInstance | undefined;
    const captureOperationReload = (spy: MockInstance) => {
      operationReload = spy;
    };

    function ControlledCanvas() {
      const [document, setDocument] = useState({
        spec: initialSpec,
        editor: initialEditor
      });
      const [runtimeSnapshot, setRuntimeSnapshot] =
        useState<Parameters<typeof WorkflowCanvas>[0]['runtimeSnapshot']>();
      return (
        <WorkflowCanvas
          spec={document.spec}
          editor={document.editor}
          issues={[]}
          runtimeSnapshot={runtimeSnapshot}
          toolbar={
            <>
              <OperationReloadProbe onCapture={captureOperationReload} />
              <button
                type="button"
                onClick={() =>
                  setRuntimeSnapshot({
                    executionId: 'execution-live',
                    executionStatus: 'running',
                    nodes: new Map([
                      [
                        'compose-answer',
                        {
                          status: 'running',
                          attemptNumber: 1
                        }
                      ]
                    ])
                  })
                }
              >
                模拟节点状态
              </button>
            </>
          }
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onAlignedDocumentChange={(next) => {
            onAlignedDocumentChange(next);
            setDocument(next);
          }}
        />
      );
    }

    render(<ControlledCanvas />);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    expect(operationReload).toBeDefined();
    operationReload?.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '展开提示词模板节点' }));
    const promptEditor = screen.getByRole('textbox', {
      name: '提示词模板'
    }) as HTMLTextAreaElement;
    promptEditor.focus();
    fireEvent.change(promptEditor, {
      target: { value: '保持输入焦点' }
    });

    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalled(), {
      timeout: 2_000
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '模拟节点状态' }));

    expect(promptEditor.isConnected).toBe(true);
    expect(document.activeElement).toBe(promptEditor);
    expect(promptEditor.value).toBe('保持输入焦点');
    expect(
      screen.getByRole('status', {
        name: '提示词模板节点试运行结果'
      })
    ).toBeTruthy();
    expect(operationReload).not.toHaveBeenCalled();
  });

  it('edits a prompt template in a medium dialog and commits on every close path', async () => {
    const initialSpec = createGuidedWorkflowSpec({
      key: 'prompt-large-editor',
      name: 'prompt-large-editor',
      goal: '提示词大屏编辑',
      sandbox: false
    });
    const initialEditor = createDefaultEditorDocument(initialSpec.graph);
    const onPendingDocumentChange = vi.fn();
    const onAlignedDocumentChange = vi.fn();

    function ControlledCanvas() {
      const [document, setDocument] = useState({
        spec: initialSpec,
        editor: initialEditor
      });
      return (
        <WorkflowCanvas
          spec={document.spec}
          editor={document.editor}
          issues={[]}
          resources={{ models: [], schemas: document.spec.graph.schemas }}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onPendingDocumentChange={onPendingDocumentChange}
          onAlignedDocumentChange={(next) => {
            onAlignedDocumentChange(next);
            setDocument(next);
          }}
        />
      );
    }

    render(<ControlledCanvas />);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开提示词模板节点' }));
    const inlineEditor = screen.getByRole('textbox', {
      name: '提示词模板'
    }) as HTMLTextAreaElement;
    fireEvent.change(inlineEditor, {
      target: { value: '初始内容 {{ start.request.question }}' }
    });
    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalled(), {
      timeout: 2_000
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });

    expect(inlineEditor.value).toBe('初始内容 {{start.request.question}}');
    onPendingDocumentChange.mockClear();
    onAlignedDocumentChange.mockClear();

    fireEvent.click(screen.getByRole('button', { name: '大屏编辑提示词模板' }));
    const dialog = await screen.findByRole('dialog', { name: '编辑提示词模板' });
    const largeEditor = within(dialog).getByRole('textbox') as HTMLTextAreaElement;
    const modal = dialog.closest<HTMLElement>('.ant-modal');
    const modalBody = largeEditor.closest<HTMLElement>('.ant-modal-body');
    expect(modal?.classList.contains('keeco-overlay-modal')).toBe(true);
    expect(modal?.style.width).toBe(overlayWidth('wide'));
    expect(modalBody?.style.height).toBe('');
    expect(modal?.classList.contains('keeco-overlay-canvas')).toBe(true);
    expect(largeEditor.value).toBe('初始内容 {{start.request.question}}');

    const longPrompt = `${'长'.repeat(8_001)} {{ start.request.question }}`;
    const normalizedLongPrompt = `${'长'.repeat(8_001)} {{start.request.question}}`;
    fireEvent.change(largeEditor, { target: { value: longPrompt } });
    expect(largeEditor.value).toBe(normalizedLongPrompt);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 500));
    });
    expect(onPendingDocumentChange).not.toHaveBeenCalled();
    expect(onAlignedDocumentChange).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));
    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalled(), {
      timeout: 2_000
    });
    expect(onPendingDocumentChange).toHaveBeenCalledTimes(1);
    expect(inlineEditor.value).toBe(normalizedLongPrompt);
    let latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
      { spec: typeof initialSpec } | undefined;
    let prompt = latest?.spec.graph.nodes.find(({ kind }) => kind === 'Prompt');
    expect(prompt?.kind === 'Prompt' ? prompt.config.prompt.template : undefined).toBe(
      normalizedLongPrompt
    );

    onPendingDocumentChange.mockClear();
    onAlignedDocumentChange.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '大屏编辑提示词模板' }));
    const closeDialog = await screen.findByRole('dialog', { name: '编辑提示词模板' });
    const closeEditor = within(closeDialog).getByRole('textbox');
    fireEvent.change(closeEditor, { target: { value: '通过关闭按钮保存' } });
    const closeButton = closeDialog.querySelector<HTMLButtonElement>('.ant-modal-close');
    expect(closeButton).toBeTruthy();
    fireEvent.click(closeButton!);
    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalled(), {
      timeout: 2_000
    });
    latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
      { spec: typeof initialSpec } | undefined;
    prompt = latest?.spec.graph.nodes.find(({ kind }) => kind === 'Prompt');
    expect(prompt?.kind === 'Prompt' ? prompt.config.prompt.template : undefined).toBe(
      '通过关闭按钮保存'
    );

    onAlignedDocumentChange.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '大屏编辑提示词模板' }));
    const emptyDialog = await screen.findByRole('dialog', { name: '编辑提示词模板' });
    fireEvent.change(within(emptyDialog).getByRole('textbox'), { target: { value: '' } });
    fireEvent.click(within(emptyDialog).getByRole('button', { name: '完成' }));
    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalled(), {
      timeout: 2_000
    });
    latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
      { spec: typeof initialSpec } | undefined;
    prompt = latest?.spec.graph.nodes.find(({ kind }) => kind === 'Prompt');
    expect(prompt?.kind === 'Prompt' ? prompt.config.prompt.template : undefined).toBe(
      PROMPT_TEMPLATE_PLACEHOLDER
    );
  }, 20_000);

  it('keeps the model instructions caret stable while controlled edits are accepted', async () => {
    const initialSpec = createRunnableWorkflowSpec({
      key: 'controlled-model-instructions',
      name: 'controlled-model-instructions',
      goal: '你是办公助手',
      sandbox: false,
      modelId: 'deepseek-v4-flash',
      modelCatalogId: 'deepseek-v4-flash',
      modelRevisionDigest: `sha256:${'a'.repeat(64)}`
    });
    const initialEditor = createDefaultEditorDocument(initialSpec.graph);
    const onAlignedDocumentChange = vi.fn();

    function ControlledCanvas() {
      const [document, setDocument] = useState({
        spec: initialSpec,
        editor: initialEditor
      });
      return (
        <WorkflowCanvas
          spec={document.spec}
          editor={document.editor}
          issues={[]}
          resources={{ models: [], schemas: document.spec.graph.schemas }}
          onAddNode={() => undefined}
          onSelect={() => undefined}
          onDeleteNodes={() => undefined}
          onDeleteEdges={() => undefined}
          onViewportChange={() => undefined}
          onAlignedDocumentChange={(next) => {
            onAlignedDocumentChange(next);
            setDocument(next);
          }}
        />
      );
    }

    render(<ControlledCanvas />);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开大模型调用节点' }));
    const instructions = screen.getByRole('textbox', {
      name: '这一步要做什么'
    }) as HTMLTextAreaElement;
    expect(instructions.maxLength).toBe(-1);
    instructions.focus();
    instructions.setSelectionRange(2, 2);
    onAlignedDocumentChange.mockClear();
    fireEvent.compositionStart(instructions);
    fireEvent.change(instructions, {
      target: {
        value: '你要是办公助手',
        selectionStart: 3,
        selectionEnd: 3
      }
    });

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 500));
    });
    expect(onAlignedDocumentChange).not.toHaveBeenCalled();
    fireEvent.compositionEnd(instructions, { data: '要' });

    await waitFor(() => expect(onAlignedDocumentChange).toHaveBeenCalled(), {
      timeout: 2_000
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });

    expect(instructions.isConnected).toBe(true);
    expect(document.activeElement).toBe(instructions);
    expect(instructions.value).toBe('你要是办公助手');
    expect(instructions.selectionStart).toBe(3);
    expect(instructions.selectionEnd).toBe(3);
    const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as {
      spec: typeof initialSpec;
    };
    const modelCall = latest.spec.graph.nodes.find(({ kind }) => kind === 'ModelCall');
    expect(
      modelCall?.kind === 'ModelCall' ? modelCall.config.modelCall.instructions : undefined
    ).toBe('你要是办公助手');

    fireEvent.click(screen.getByRole('button', { name: '大屏编辑系统提示词' }));
    const fullscreenEditor = await screen.findByRole('textbox', {
      name: '系统提示词大屏编辑器'
    });
    const modalContent = fullscreenEditor.closest<HTMLElement>('.ant-modal-container');
    const modalBody = fullscreenEditor.closest<HTMLElement>('.ant-modal-body');
    const modal = fullscreenEditor.closest<HTMLElement>('.ant-modal');
    expect(modal?.classList.contains('keeco-overlay-modal')).toBe(true);
    expect(modal?.style.width).toBe(overlayWidth('wide'));
    expect(modalContent?.style.display).not.toBe('grid');
    expect(modalContent?.style.height).not.toBe('100vh');
    expect(modalBody?.style.height).toBe('');
    const unrestrictedPrompt = '长'.repeat(8_001);
    fireEvent.change(fullscreenEditor, {
      target: { value: unrestrictedPrompt }
    });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));

    await waitFor(() => expect(instructions.value).toBe(unrestrictedPrompt), {
      timeout: 2_000
    });
  });

  it('marks an edit pending immediately and flushes it before a canvas action', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'flush-inline-form',
      name: 'flush-inline-form',
      goal: '操作前刷新节点表单',
      sandbox: false
    });
    const onPendingDocumentChange = vi.fn();
    const onAlignedDocumentChange = vi.fn();
    const onAction = vi.fn();

    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        toolbar={<button onClick={onAction}>保存当前编辑</button>}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
        onPendingDocumentChange={onPendingDocumentChange}
        onAlignedDocumentChange={onAlignedDocumentChange}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开提示词模板节点' }));
    fireEvent.change(screen.getByRole('textbox', { name: '提示词模板' }), {
      target: { value: '点击操作前必须刷新' }
    });

    expect(onPendingDocumentChange).toHaveBeenCalledTimes(1);
    expect(onAlignedDocumentChange).not.toHaveBeenCalled();

    const action = screen.getByRole('button', { name: '保存当前编辑' });
    fireEvent.pointerDown(action);
    expect(onAlignedDocumentChange).toHaveBeenCalledTimes(1);
    const latest = onAlignedDocumentChange.mock.calls[0]?.[0] as { spec: typeof spec };
    const prompt = latest.spec.graph.nodes.find(({ id }) => id === 'compose-answer');
    expect(prompt?.kind === 'Prompt' ? prompt.config.prompt.template : undefined).toBe(
      '点击操作前必须刷新'
    );
    fireEvent.click(action);
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('persists a subcanvas form change without dropping nodes outside the projection', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'subcanvas-inline-form',
      name: 'subcanvas-inline-form',
      goal: '局部编辑保持完整图',
      sandbox: false
    });
    const onAlignedDocumentChange = vi.fn();

    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        visibleNodeIds={new Set(['compose-answer'])}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
        onAlignedDocumentChange={onAlignedDocumentChange}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开提示词模板节点' }));
    fireEvent.change(screen.getByRole('textbox', { name: '提示词模板' }), {
      target: { value: '子画布内直接编辑' }
    });

    await waitFor(
      () => {
        const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
          { spec: typeof spec } | undefined;
        expect(latest?.spec.graph.nodes.map(({ id }) => id)).toEqual(
          spec.graph.nodes.map(({ id }) => id)
        );
        expect(latest?.spec.graph.controlEdges).toEqual(spec.graph.controlEdges);
        const prompt = latest?.spec.graph.nodes.find(({ id }) => id === 'compose-answer');
        expect(prompt?.kind === 'Prompt' ? prompt.config.prompt.template : undefined).toBe(
          '子画布内直接编辑'
        );
      },
      { timeout: 2_000 }
    );
  });

  it('persists an upstream variable selected inside a node form', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'variable-selector',
      name: 'variable-selector',
      goal: 'variable-selector',
      sandbox: false
    });
    const end = spec.graph.nodes.find(({ kind }) => kind === 'End');
    if (!end) throw new Error('fixture requires end node');
    end.inputs = [
      {
        name: 'answer',
        schemaRef: '#/schemas/Text',
        expression: {
          kind: 'ref',
          ref: { reference: 'compose-answer.text' }
        }
      }
    ];
    const onAlignedDocumentChange = vi.fn();

    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
        onAlignedDocumentChange={onAlignedDocumentChange}
        resources={{ models: [], schemas: spec.graph.schemas }}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开结束节点' }));
    const selector = screen.getByRole('combobox', {
      name: '选择上游变量'
    }) as HTMLSelectElement;
    expect(selector.value).toBe('compose-answer.text');
    expect(selector.dataset.includeSchemaTypes).toBe('object,string');
    fireEvent.change(selector, { target: { value: 'start.request.question' } });

    await waitFor(
      () => {
        const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
          { spec: typeof spec } | undefined;
        const latestEnd = latest?.spec.graph.nodes.find(({ kind }) => kind === 'End');
        expect(latestEnd?.inputs).toEqual([
          {
            name: 'result',
            schemaRef: spec.interface.outputSchemaRef,
            expression: {
              kind: 'object',
              object: {
                fields: [
                  {
                    name: 'answer',
                    value: { kind: 'ref', ref: { reference: 'start.request.question' } }
                  }
                ]
              }
            }
          }
        ]);
      },
      { timeout: 2_000 }
    );
  });

  it('persists a semantic wait field through the FlowGram document', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'wait-inline-form',
      name: 'wait-inline-form',
      goal: 'wait-inline-form',
      sandbox: false
    });
    spec.graph.nodes.push(createCatalogNode('Wait', 'wait-inline'));
    const onAlignedDocumentChange = vi.fn();

    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
        onAlignedDocumentChange={onAlignedDocumentChange}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    fireEvent.click(screen.getByRole('button', { name: '展开等待节点' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: '等待时长' }), {
      target: { value: '2' }
    });

    await waitFor(
      () => {
        const latest = onAlignedDocumentChange.mock.calls.at(-1)?.[0] as
          { spec: typeof spec } | undefined;
        const wait = latest?.spec.graph.nodes.find(({ id }) => id === 'wait-inline');
        expect(wait?.kind === 'Wait' ? wait.config.wait.durationSeconds : undefined).toBe(120);
      },
      { timeout: 2_000 }
    );
  });

  it('exposes only canvas-backed materials with unique icons', () => {
    expect(canvasCatalogMaterials.length).toBeGreaterThan(0);
    expect(canvasCatalogMaterials.find(({ kind }) => kind === 'Prompt')?.formMaterials).toEqual([
      'PromptEditor',
      'VariableSelector',
      'JsonCodeEditor'
    ]);
    expect(canvasCatalogMaterials.find(({ kind }) => kind === 'ModelCall')?.formMaterials).toEqual([
      'VariableSelector',
      'JsonCodeEditor'
    ]);
    expect(canvasCatalogMaterials.find(({ kind }) => kind === 'Input')?.formMaterials).toEqual([
      'VariableSelector',
      'JsonCodeEditor'
    ]);
    expect(canvasCatalogMaterials.find(({ kind }) => kind === 'Wait')?.formMaterials).toEqual([]);
    expect(canvasCatalogMaterials.some(({ kind }) => kind === 'Schedule')).toBe(false);
    expect(canvasCatalogMaterials.some(({ kind }) => kind === 'Compensate')).toBe(false);
    expect(canvasCatalogMaterials.some(({ kind }) => kind === 'ArtifactExecution')).toBe(true);
    expect(canvasCatalogMaterials.some(({ kind }) => kind === 'ToolLoop')).toBe(false);
    expect(new Set(nativeNodeMaterials.map(({ icon }) => icon)).size).toBe(
      nativeNodeMaterials.length
    );
    expect(
      new Set(
        flowgramNodeRegistries
          .filter(({ meta }) => meta?.nodePanelVisible)
          .map(({ type }) => String(type))
      )
    ).toEqual(new Set(canvasCatalogMaterials.map(({ kind }) => kind)));
    expect(
      flowgramNodeRegistries.every(
        ({ formMeta }) =>
          typeof formMeta === 'function' ||
          (typeof formMeta === 'object' &&
            formMeta !== null &&
            'render' in formMeta &&
            typeof formMeta.render === 'function')
      )
    ).toBe(true);
    expect(
      flowgramNodeRegistries.every(
        ({ meta }) =>
          meta?.expandable === true &&
          meta.defaultExpanded === false &&
          meta.autoResizeDisable === false
      )
    ).toBe(true);
    expect(
      flowgramNodeRegistries.every(
        ({ formMeta }) =>
          typeof formMeta === 'object' &&
          formMeta !== null &&
          'effect' in formMeta &&
          Boolean(formMeta.effect?.outputs) &&
          Boolean(formMeta.effect?.displayName) &&
          'validateTrigger' in formMeta &&
          formMeta.validateTrigger === ValidateTrigger.onChange &&
          'validate' in formMeta &&
          Boolean(formMeta.validate)
      )
    ).toBe(true);
  });

  it('replaces the material rail with a drawer trigger on compact viewports', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'compact-smoke',
      name: 'compact-smoke',
      goal: 'compact-smoke',
      sandbox: false
    });
    const onOpenCatalog = vi.fn();

    render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        showCatalog={false}
        onOpenCatalog={onOpenCatalog}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    expect(screen.queryByRole('region', { name: '节点组件' })).toBeNull();
    expect(
      within(screen.getByRole('complementary', { name: '画布工具栏' })).queryByRole('button', {
        name: '打开节点库'
      })
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '打开节点库' }));
    expect(onOpenCatalog).toHaveBeenCalledTimes(1);
  });

  it('names invalid JSON node schema diagnostics in the UI language', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'json-schema-form',
      name: 'json-schema-form',
      goal: 'json-schema-form',
      sandbox: false
    });
    spec.graph.nodes.push(createCatalogNode('Json', 'json-form'));

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    const form = container.querySelector<HTMLElement>('[data-flowgram-node-form="Json"]');
    expect(form).toBeTruthy();
    fireEvent.click(within(form as HTMLElement).getByRole('button', { name: /展开.+节点/ }));
    const schema = within(form as HTMLElement).getByRole('textbox', {
      name: '解析后的数据结构'
    }) as HTMLTextAreaElement;

    fireEvent.change(schema, { target: { value: '{' } });
    await waitFor(() => {
      const error = within(form as HTMLElement).getByText(/结构声明无效/).textContent ?? '';
      expect(error).toContain('JSON 内容格式无效');
      expect(error).not.toMatch(/Invalid specification|SyntaxError|expected/);
    });

    fireEvent.change(schema, {
      target: {
        value: JSON.stringify({
          type: 'object',
          extra: 1,
          enum: [],
          properties: [],
          required: []
        })
      }
    });
    await waitFor(() => {
      const error = within(form as HTMLElement).getByText(/结构声明无效/).textContent ?? '';
      expect(error).toContain('未声明的配置项「extra」');
      expect(error).not.toMatch(/Invalid specification|unknown property|expected/);
    });
  }, 20_000);

  it('names invalid advanced expression diagnostics in the UI language', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'end-expression-form',
      name: 'end-expression-form',
      goal: 'end-expression-form',
      sandbox: false
    });

    const { container } = render(
      <WorkflowCanvas
        spec={spec}
        editor={createDefaultEditorDocument(spec.graph)}
        issues={[]}
        onAddNode={() => undefined}
        onSelect={() => undefined}
        onDeleteNodes={() => undefined}
        onDeleteEdges={() => undefined}
        onViewportChange={() => undefined}
      />
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    const endForm = container.querySelector<HTMLElement>('[data-flowgram-node-form="End"]');
    expect(endForm).toBeTruthy();
    fireEvent.click(within(endForm as HTMLElement).getByRole('button', { name: '展开结束节点' }));
    fireEvent.click(
      within(endForm as HTMLElement).getByRole('button', {
        name: '编辑返回结果高级表达式'
      })
    );
    const editor = within(endForm as HTMLElement).getByRole('textbox', {
      name: 'FlowGram JSON 编辑器'
    }) as HTMLTextAreaElement;

    fireEvent.change(editor, { target: { value: '{' } });
    await waitFor(() => {
      expect(within(endForm as HTMLElement).getByText('JSON 内容格式无效')).toBeTruthy();
    });
    expect(within(endForm as HTMLElement).queryByText(/SyntaxError|Unexpected/)).toBeNull();

    fireEvent.change(editor, { target: { value: '{}' } });
    await waitFor(() => {
      expect(within(endForm as HTMLElement).getByText('表达式必须包含 kind')).toBeTruthy();
    });

    fireEvent.change(editor, { target: { value: '{"kind":"ref"}' } });
    await waitFor(() => {
      expect(within(endForm as HTMLElement).getByText('表达式必须包含 ref 配置')).toBeTruthy();
    });
  }, 20_000);
});
