import { catalogDiscoveryTools, localizedAssetField } from '@keeco/contracts';
import { builtinCapabilityOwner } from '@keeco/plugins/catalog/portable';

import type { CapabilityProvider, ToolDefinition } from '@keeco/harness/runtime/tools';

/** A plugin contributes existing handlers to the one runtime. It owns no
 * permission store or alternate dispatcher. IDs here are package aliases. */
export interface CapabilityPlugin {
  readonly provider: CapabilityProvider;
  readonly tools: readonly ToolDefinition[];
}

const builtin = (id: string, name: string): CapabilityProvider => ({ id, name, kind: 'builtin' });

/** Composition-time attribution for existing KeeCo tools. These rules never
 * manufacture tools: only definitions the business owner actually supplied
 * are packaged. External plugins should declare their provider explicitly. */
export function builtinCapabilityProvider(
  tool: Pick<ToolDefinition, 'name' | 'display'>
): CapabilityProvider | undefined {
  const id = tool.name;
  const owner = builtinCapabilityOwner(id);
  if (owner === 'meeting') return builtin('@keeco/meeting', '会议');
  if (owner === 'authoring') return builtin('@keeco/authoring', '资源创作');
  if (owner === 'project-files' || /^device\.(files|material)\./.test(id))
    return builtin('@keeco/project-workspace', '项目文件与执行环境');
  if (owner === 'workspace-files' || id.startsWith('workspace.files.'))
    return builtin('@keeco/workspace-files', '工作区文件');
  if (owner === 'desktop-files') return builtin('@keeco/desktop-files', '本机文件');
  if (id.startsWith('files.')) return builtin('@keeco/files', '文件与目录');
  if (id.startsWith('knowledge.')) return builtin('@keeco/knowledge', '知识库');
  if (id.startsWith('organization.')) return builtin('@keeco/identity-directory', '通讯录');
  if (/^project\.(files|process)\./.test(id))
    return builtin('@keeco/project-workspace', '项目文件与执行环境');
  if (id.startsWith('git.')) return builtin('@keeco/git', 'Git');
  if (id.startsWith('shell.')) return builtin('@keeco/shell', '命令执行');
  if (id.startsWith('project.')) return builtin('@keeco/plugins/projects', '项目管理');
  if (localizedAssetField(tool.display, 'provider') === '会话管理')
    return builtin('@keeco/session-management', '会话管理');
  if (id.startsWith('browser.')) return builtin('browser-use', '浏览器');
  if (id.startsWith('computer.')) return builtin('computer-use', '电脑');
  if (id.startsWith('office.') || id.includes('office'))
    return builtin('@keeco/office', '办公文档');
  if (id.startsWith('genui.')) return builtin('@keeco/genui', '交互界面');
  if (id.startsWith('intent.')) return builtin('@keeco/intent-router', '任务建议');
  if (id.startsWith('memory.')) return builtin('@keeco/memory', '记忆');
  if (id.startsWith('web.')) return builtin('@keeco/websearch', '网页搜索');
  if (/research/i.test(id) || id === 'report.html') return builtin('@keeco/research', '研究');
  if (id.startsWith('automation.')) return builtin('@keeco/automation', '自动化');
  if (id.startsWith('agent_creator_')) return builtin('@keeco/agent-creator', '智能体创建');
  if (id.startsWith('agent_optimize_')) return builtin('@keeco/agent-optimizer', '智能体优化');
  if (id.startsWith('skill_creator_')) return builtin('@keeco/skill-creator', '技能创建');
  if (id.startsWith('skill_optimize_')) return builtin('@keeco/skill-optimizer', '技能优化');
  if (catalogDiscoveryTools.includes(id))
    return builtin('@keeco/session-runtime', '会话与任务协作');
  if (/^(agent-authoring|agent\.catalog)/.test(id))
    return builtin('@keeco/agent-authoring', '智能体创作');
  if (/^(skill|skills-admin)/.test(id)) return builtin('@keeco/skill-authoring', '技能创作与管理');
  if (id.startsWith('workflow')) return builtin('@keeco/workflow-authoring', '工作流');
  if (
    id === 'tools.load' ||
    id === 'catalog.consult' ||
    id === 'catalog.result' ||
    /^(agent|session|model)\./.test(id)
  )
    return builtin('@keeco/session-runtime', '会话与任务协作');
  return undefined;
}

/** One lifecycle handle per provided bundle; plugin IDs are not UI domains. */
export function capabilityPlugins(
  definitions: readonly ToolDefinition[]
): readonly CapabilityPlugin[] {
  const groups = new Map<string, { provider: CapabilityProvider; tools: ToolDefinition[] }>();
  for (const tool of definitions) {
    const provider = tool.capabilityProvider ??
      builtinCapabilityProvider(tool) ?? {
        id: tool.executionPin?.capability ?? tool.name,
        name: tool.executionPin?.capability ?? tool.name,
        kind: 'plugin' as const
      };
    const previous = groups.get(provider.id);
    if (
      previous &&
      (previous.provider.name !== provider.name || previous.provider.kind !== provider.kind)
    )
      throw new Error(`capability_provider_conflict:${provider.id}`);
    const group = previous ?? { provider, tools: [] };
    group.tools.push({ ...tool, capabilityProvider: provider });
    groups.set(provider.id, group);
  }
  return [...groups.values()];
}
