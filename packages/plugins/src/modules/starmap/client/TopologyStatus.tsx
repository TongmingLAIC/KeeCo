import {
  Ban,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  Clock3,
  Hourglass,
  Layers3,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  TimerOff
} from 'lucide-react';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { TopologyEdge, TopologyPhase } from './connectionTopology';

const symbols = {
  pending: CircleAlert,
  waiting: Clock3,
  receipt: Hourglass,
  revoking: ShieldOff,
  negotiating: Hourglass,
  stopped: CirclePause,
  expired: TimerOff,
  connecting: LoaderCircle,
  probing: LoaderCircle,
  retrying: RefreshCw,
  connected: CircleCheck,
  unprobed: CircleDashed,
  blocked: Ban,
  unavailable: CircleX,
  authorizing: Clock3,
  authorized: ShieldCheck,
  service: CircleCheck,
  paused: CirclePause,
  offline: CircleAlert
} satisfies Record<TopologyPhase, typeof CircleAlert>;

export function TopologySignal({ phase }: { phase: TopologyPhase | undefined }) {
  const Icon = phase ? symbols[phase] : CircleDashed;
  return <Icon className="topology-signal" data-phase={phase} size={14} aria-hidden />;
}

export function TopologyStatus({ edge }: { edge: TopologyEdge }) {
  return (
    <span className="topology-status" data-tone={edge.tone} data-phase={edge.phase}>
      <TopologySignal phase={edge.phase} />
      <span>{copy(edge.status)}</span>
    </span>
  );
}

export function TopologyNodeStatus({ edges }: { edges: readonly TopologyEdge[] }) {
  if (edges.length === 1) return <TopologyStatus edge={edges[0]!} />;
  return (
    <span className="topology-status">
      <Layers3 size={14} aria-hidden />
      {copy('{{v0}} 条连接', { v0: edges.length })}
    </span>
  );
}
