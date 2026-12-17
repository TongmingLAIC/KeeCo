type FlowgramPortDirection = 'input' | 'output';

export interface FlowgramPortDefinition {
  type: FlowgramPortDirection;
  portID: string;
  location?: 'top' | 'bottom';
  locationConfig: {
    left?: number | string;
    right?: number;
    top: string;
  };
}

export function flowgramPortID(
  nodeID: string,
  direction: FlowgramPortDirection,
  semanticPort: string
) {
  return `${nodeID}::${direction}::${semanticPort}`;
}

export function semanticPortID(
  nodeID: string,
  direction: FlowgramPortDirection,
  value: string | undefined,
  fallback: string
) {
  const normalized = value?.trim();
  if (!normalized) return fallback;
  const prefix = `${nodeID}::${direction}::`;
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) || fallback : normalized;
}

/**
 * FlowGram defaults every port of the same direction to the same center point.
 * Distribute multi-port nodes vertically so branch, timeout and error paths
 * remain individually draggable.
 */
export function flowgramPortDefinitions(
  nodeID: string,
  direction: FlowgramPortDirection,
  semanticPorts: readonly string[],
  stacked = false
): FlowgramPortDefinition[] {
  return semanticPorts.map((semanticPort, index): FlowgramPortDefinition => {
    const port = { type: direction, portID: flowgramPortID(nodeID, direction, semanticPort) };
    const position = `${flowgramPortTopPercent(index, semanticPorts.length)}%`;
    return stacked
      ? {
          ...port,
          location: direction === 'input' ? 'top' : 'bottom',
          locationConfig: { left: position, top: direction === 'input' ? '0%' : '100%' }
        }
      : {
          ...port,
          locationConfig: { ...(direction === 'input' ? { left: 0 } : { right: 0 }), top: position }
        };
  });
}

export function flowgramPortTopPercent(index: number, count: number) {
  if (count <= 1) return 50;
  const inset = count === 2 ? 32 : count === 3 ? 26 : 20;
  return inset + ((100 - inset * 2) * index) / (count - 1);
}
