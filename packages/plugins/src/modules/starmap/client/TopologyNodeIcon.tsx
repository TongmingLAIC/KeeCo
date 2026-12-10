import { AppWindow, Bot, Group, MonitorSmartphone, Server } from 'lucide-react';
import type { TopologyNode } from './connectionTopology';

const icons = {
  service: Server,
  device: MonitorSmartphone,
  agent: Bot,
  'agent-client': AppWindow,
  'agent-group': Group,
  'agent-member': Bot
};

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
