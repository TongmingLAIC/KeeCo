import { useMemo } from 'react';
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
import { Button } from '@keeco/components/basic';
import { Check, Circle, CircleAlert, Clock3, LoaderCircle } from 'lucide-react';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { dependencyLayout } from '@keeco/shared/graph/dependencyLayout';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { taskStatus, type CollaborationTask } from './collaborationTasks';
import '@xyflow/react/dist/style.css';
import './taskDependencyGraph.css';

type TaskNode = Node<
  {
    task: CollaborationTask;
    current: boolean;
    compact: boolean;
  },
  'task'
>;

function TaskCard({ data }: NodeProps<TaskNode>) {
  const { task, compact } = data;
  const attention =
    task.resultValid === false ||
    ['failed', 'waiting_question', 'awaiting_resolution'].includes(task.state);
  const done = !attention && ['succeeded', 'settled'].includes(task.state);
  const Icon = attention
    ? CircleAlert
    : done
      ? Check
      : task.state === 'dispatched'
        ? LoaderCircle
        : task.state === 'pending'
          ? Clock3
          : Circle;
  return (
    <>
      <Handle type="target" position={compact ? Position.Top : Position.Left} />
      <div className="sess-graph-task nodrag" data-current={data.current}>
        <Button type="text" block aria-pressed={data.current} title={task.title}>
          <strong>{task.title}</strong>
          <span data-tone={attention ? 'attention' : done ? 'done' : 'normal'}>
            <Icon aria-hidden size={13} />
            {taskStatus(task)}
          </span>
        </Button>
      </div>
      <Handle type="source" position={compact ? Position.Bottom : Position.Right} />
    </>
  );
}
const nodeTypes = { task: TaskCard };

/** Order the visible facts by dependency depth. Unresolved cycles stay visible with their actual edges. */
export function taskLayout(tasks: CollaborationTask[]) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const { columns, edges } = dependencyLayout(
    tasks.map((task) => ({
      id: task.id,
      dependsOn: task.waits
    }))
  );
  return {
    columns: columns.map((column) => column.map((node) => byId.get(node.id)!)),
    edges: edges.map((edge) => ({ ...edge, markerEnd: { type: MarkerType.ArrowClosed } }))
  };
}

export default function TaskDependencyGraph({
  tasks,
  current,
  select
}: {
  tasks: CollaborationTask[];
  current: string | undefined;
  select: (id: string) => void;
}) {
  const compact = useCompactViewport();
  const { columns, edges } = useMemo(() => taskLayout(tasks), [tasks]);
  const nodes: TaskNode[] = columns.flatMap((column, layer) =>
    column.map((task, i) => {
      const offset = i - (column.length - 1) / 2;
      return {
        id: task.id,
        type: 'task',
        position: compact
          ? { x: offset * 150, y: layer * 108 }
          : { x: layer * 216, y: offset * 94 },
        data: { task, current: current === task.id, compact }
      };
    })
  );
  return (
    <div role="region" aria-label={copy('任务依赖图')} className="sess-task-graph">
      <ReactFlow
        key={compact ? 'vertical' : 'horizontal'}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={(_, node) => select(node.id)}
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
  );
}
