import { AppWindow, Bot, MonitorSmartphone, Server } from 'lucide-react';
import type { TopologyNode } from './connectionTopology';

const icons = { service: Server, device: MonitorSmartphone, agent: Bot, 'agent-client': AppWindow };

export function TopologyNodeIcon({
  kind,
  size = 20
}: {
  kind: TopologyNode['kind'];
  size?: number;
}) {
  const Icon = icons[kind];
  return <Icon size={size} aria-hidden />;
}
