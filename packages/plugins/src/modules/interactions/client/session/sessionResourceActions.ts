import type { AgentInputComposerExtensionAction } from '@keeco/components/advanced/AgentInputComposer';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Monitor } from 'lucide-react';

/** The agent cannot connect the desktop itself, so the composer offers it to the person. */
export function sessionResourceActions(
  open: (kind: 'computer') => void
): AgentInputComposerExtensionAction[] {
  return [
    {
      id: 'computer',
      label: interfaceCopy('电脑操作'),
      description: interfaceCopy('连接当前桌面，交给智能体操作'),
      icon: Monitor,
      onSelect: () => open('computer')
    }
  ];
}
