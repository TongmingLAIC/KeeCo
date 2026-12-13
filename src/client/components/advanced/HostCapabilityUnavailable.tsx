import type { ReactNode } from 'react';
import { ContentState } from '../basic/ContentState';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

const explanations = {
  workflowCanvas: [
    '请在桌面端或网页端编辑',
    '手机和平板上的 KeeCo 不包含编排画布，已发布的智能体和工作流仍可在这里使用。'
  ],
  managedPlugins: [
    '请在桌面端或网页端管理插件',
    '手机和平板上的 KeeCo 不安装、启用或停用插件，已启用的插件仍可在会话中使用。'
  ],
  memoryLibraries: [
    '请在桌面端或网页端管理记忆库',
    '手机和平板上的 KeeCo 可以查看记忆，记忆库的连接与管理在桌面端或网页端完成。'
  ],
  modelOperations: [
    '请在桌面端或网页端使用模型操作',
    '语音转写等模型操作不在手机和平板上提供，对话模型仍可在这里配置和使用。'
  ]
} as const;

/** Explains, at the entry, a capability this host does not offer and where it is available. */
export function HostCapabilityUnavailable({
  capability,
  layout,
  actions
}: {
  capability: keyof typeof explanations;
  layout?: 'section' | 'fill';
  actions?: ReactNode;
}) {
  useInterfaceLanguage();
  const [title, description] = explanations[capability];
  return (
    <ContentState
      layout={layout}
      title={interfaceCopy(title)}
      description={interfaceCopy(description)}
      actions={actions}
    />
  );
}
