import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { TopologyNode } from './connectionTopology';
import type { GroupDirectoryState } from './useStarmapAgentGroups';

const directoryMessages = {
  pending: '正在读取智能体群…',
  partial: '部分群目录暂不可用。',
  error: '群目录暂不可用，请稍后重新展开。',
  'not-shared': '此实体尚未共享群目录。',
  unsupported: '此实体尚未提供群目录。'
} satisfies Record<Exclude<GroupDirectoryState, 'ready'>, string>;

export function groupDirectoryMessage(node: TopologyNode, state?: GroupDirectoryState) {
  if (node.kind === 'agent-group')
    return node.childCount === 0 ? copy('暂无可见成员。') : undefined;
  if (state && state !== 'ready') return copy(directoryMessages[state]);
  if (state === 'ready' && node.childCount === 0) return copy('暂无可见的智能体群。');
  return undefined;
}
