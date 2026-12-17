import { useCallback, useEffect, useId, useMemo } from 'react';
import {
  Background,
  getViewportForBounds,
  Panel,
  ReactFlow,
  useReactFlow,
  useStore,
  ViewportPortal
} from '@xyflow/react';
import { Maximize, Minus, Plus } from 'lucide-react';
import { IconButton, SvgActionGroup } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { layoutMemoryGraph, type GraphSnapshot } from './memoryGraphLayout';
import '@xyflow/react/dist/style.css';
import './MemoryGraphCanvas.css';

type PlacedGraph = ReturnType<typeof layoutMemoryGraph>;

function ViewControls({ bounds }: { bounds: PlacedGraph['bounds'] }) {
  const flow = useReactFlow();
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  const { x, y, width: graphWidth, height: graphHeight } = bounds;
  const fit = useCallback(() => {
    if (width && height) {
      void flow.setViewport(
        getViewportForBounds(
          { x, y, width: graphWidth, height: graphHeight },
          width,
          height,
          0.04,
          1.55,
          0.12
        )
      );
    }
  }, [x, y, graphWidth, graphHeight, flow, height, width]);
  useEffect(fit, [fit]);
  return (
    <Panel position="top-right" className="memory-graph-controls">
      <IconButton
        label={copy('缩小')}
        icon={<Minus size={16} />}
        onClick={() => void flow.zoomOut()}
      />
      <IconButton
        label={copy('放大')}
        icon={<Plus size={16} />}
        onClick={() => void flow.zoomIn()}
      />
      <IconButton label={copy('适应画布')} icon={<Maximize size={15} />} onClick={fit} />
    </Panel>
  );
}

export function MemoryGraphCanvas({
  graph,
  colors,
  title,
  selected,
  onSelect
}: {
  graph: GraphSnapshot;
  title: string;
  colors: Map<string, string>;
  selected?: string;
  onSelect(id?: string): void;
}) {
  const model = useMemo(() => layoutMemoryGraph(graph), [graph]);
  const { bounds, nodes, edges } = model;
  const marker = useId();
  const active = selected && model.byId.has(selected) ? selected : undefined;
  const nearby = new Set(active ? [active] : []);
  if (active) {
    for (const edge of edges) {
      if (edge.source === active) nearby.add(edge.target);
      if (edge.target === active) nearby.add(edge.source);
    }
  }
  return (
    <div
      className="memory-graph-canvas"
      role="group"
      aria-label={title}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onSelect();
      }}
    >
      <ReactFlow
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        panActivationKeyCode={null}
        zoomOnDoubleClick={false}
        minZoom={0.04}
        maxZoom={5}
        proOptions={{ hideAttribution: true }}
        onPaneClick={() => {
          if (active) onSelect();
        }}
      >
        <Background gap={20} size={1} color="var(--keeco-color-split)" />
        <ViewportPortal>
          <svg
            className="memory-graph-drawing"
            role="group"
            aria-label={copy('节点列表')}
            style={{ left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height }}
            viewBox={`${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}`}
          >
            <defs>
              {['normal', 'active'].map((state) => (
                <marker
                  key={state}
                  id={marker + state}
                  viewBox="0 0 8 8"
                  markerWidth="7"
                  markerHeight="7"
                  refX="7"
                  refY="4"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path
                    d="M 0 0 L 8 4 L 0 8 Z"
                    className="memory-graph-arrow"
                    data-active={state === 'active'}
                  />
                </marker>
              ))}
            </defs>
            {edges.map((edge) => {
              const direct = !!active && (edge.source === active || edge.target === active);
              return (
                <g
                  key={edge.index}
                  className="memory-graph-edge"
                  data-active={direct}
                  data-muted={!!active && !direct}
                >
                  <path
                    d={edge.path}
                    markerEnd={`url(#${marker + (direct ? 'active' : 'normal')})`}
                  />
                  {(direct || (!active && edges.length <= 24)) && (
                    <text x={edge.x} y={edge.y - 4} textAnchor="middle">
                      {edge.relation}
                    </text>
                  )}
                </g>
              );
            })}
            {nodes.map((node) => {
              const label = node.label || node.id;
              return (
                <SvgActionGroup
                  key={node.id}
                  className="memory-graph-node nodrag nopan"
                  aria-label={label}
                  aria-pressed={node.id === active}
                  data-library-item={node.id}
                  data-muted={!!active && !nearby.has(node.id)}
                  transform={`translate(${node.x} ${node.y})`}
                  onActivate={() => onSelect(node.id)}
                >
                  <title>
                    {label} · {node.type}
                  </title>
                  <circle className="memory-graph-hit" r={Math.max(18, node.radius + 6)} />
                  <circle
                    className="memory-graph-dot"
                    r={node.radius}
                    fill={colors.get(node.type) ?? 'var(--keeco-color-text-tertiary)'}
                  />
                  <text
                    data-auto-hidden={nodes.length > 80 && node.degree < 3 && !nearby.has(node.id)}
                    y={node.radius + 16}
                    textAnchor="middle"
                  >
                    {Array.from(label).length > 16
                      ? Array.from(label).slice(0, 15).join('') + '…'
                      : label}
                  </text>
                </SvgActionGroup>
              );
            })}
          </svg>
        </ViewportPortal>
        <ViewControls bounds={bounds} />
      </ReactFlow>
    </div>
  );
}
