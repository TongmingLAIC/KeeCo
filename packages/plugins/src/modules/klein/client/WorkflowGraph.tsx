// The task graph of one workflow call, laid out by dependency depth like the task graph of
// collaborations. It only shows what the call recorded; the card around it owns the state.
import { useMemo, useState } from 'react';
import { Button } from '@keeco/components/basic';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Node,
  type NodeProps
} from '@xyflow/react';
import { Check, Circle, CircleAlert, Clock3, LoaderCircle, Pause } from 'lucide-react';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { dependencyLayout } from '@keeco/shared/graph/dependencyLayout';
import { useCompactViewport } from '@keeco/shared/hooks/useCompactViewport';
import { stateLabels, type CardNode } from './workflowCardModel';
import '@xyflow/react/dist/style.css';
import './workflowGraph.css';

type WorkflowNode = Node<{ node: CardNode; selected: boolean; compact: boolean }, 'workflow'>;

function StepCard({ data }: NodeProps<WorkflowNode>) {
  const { node, compact } = data;
  const Icon =
    node.state === 'completed'
      ? Check
      : node.state === 'running'
        ? LoaderCircle
        : node.state === 'waiting_user'
          ? Pause
          : node.state === 'failed'
            ? CircleAlert
            : node.state === 'skipped'
              ? Circle
              : Clock3;
  return (
    <>
      <Handle type="target" position={compact ? Position.Top : Position.Left} />
      <div
        className="sess-workflow-step nodrag"
        data-state={node.state}
        data-selected={data.selected}
        data-type={node.type}
      >
        <Button type="text" block aria-pressed={data.selected} title={node.id}>
          <strong>{node.id}</strong>
          {node.tool ? <span className="sess-workflow-step-tool">{node.tool}</span> : null}
          <span className="sess-workflow-step-state">
            <Icon aria-hidden size={13} />
            {copy(stateLabels[node.state])}
          </span>
        </Button>
      </div>
      <Handle type="source" position={compact ? Position.Bottom : Position.Right} />
    </>
  );
}
const nodeTypes = { workflow: StepCard };

export default function WorkflowGraph({ nodes }: { nodes: readonly CardNode[] }) {
  const compact = useCompactViewport();
  const [selected, select] = useState<string>();
  const { columns, edges } = useMemo(
    () => dependencyLayout(nodes.map((node) => ({ id: node.id, dependsOn: node.depends_on }))),
    [nodes]
  );
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const placed: WorkflowNode[] = columns.flatMap((column, layer) =>
    column.map(({ id }, index) => {
      const offset = index - (column.length - 1) / 2;
      return {
        id,
        type: 'workflow',
        position: compact
          ? { x: offset * 190, y: layer * 118 }
          : { x: layer * 248, y: offset * 104 },
        data: { node: byId.get(id)!, selected: selected === id, compact }
      };
    })
  );
  const current = nodes.find((node) => node.id === selected);
  return (
    <>
      <div role="region" aria-label={copy('工作流图')} className="sess-workflow-graph">
        <ReactFlow
          key={compact ? 'vertical' : 'horizontal'}
          nodes={placed}
          edges={edges.map((edge) => ({
            ...edge,
            markerEnd: { type: MarkerType.ArrowClosed }
          }))}
          nodeTypes={nodeTypes}
          onNodeClick={(_, node) => select(node.id === selected ? undefined : node.id)}
          fitView
          fitViewOptions={{ padding: 0.13, maxZoom: 1, minZoom: 0.56 }}
          minZoom={0.15}
          maxZoom={2}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          nodesDraggable={false}
          nodesConnectable={false}
          deleteKeyCode={null}
          zoomOnScroll={false}
          preventScrolling={false}
          ariaLabelConfig={{
            'controls.ariaLabel': copy('图表工具'),
            'controls.zoomIn.ariaLabel': copy('放大'),
            'controls.zoomOut.ariaLabel': copy('缩小'),
            'controls.fitView.ariaLabel': copy('适应画布')
          }}
        >
          <Background gap={18} size={1} />
          <Controls
            showInteractive={false}
            orientation="horizontal"
            fitViewOptions={{ padding: 0.13, maxZoom: 1 }}
          />
        </ReactFlow>
      </div>
      {current ? (
        <dl className="sess-workflow-node">
          <div>
            <dt>{copy('节点')}</dt>
            <dd>{current.id}</dd>
          </div>
          {current.tool ? (
            <div>
              <dt>{copy('工具')}</dt>
              <dd>{current.tool}</dd>
            </div>
          ) : null}
          {current.verify ? (
            <div>
              <dt>{copy('回读')}</dt>
              <dd>{current.verify}</dd>
            </div>
          ) : null}
          {current.depends_on.length ? (
            <div>
              <dt>{copy('依赖')}</dt>
              <dd>{current.depends_on.join('、')}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </>
  );
}
