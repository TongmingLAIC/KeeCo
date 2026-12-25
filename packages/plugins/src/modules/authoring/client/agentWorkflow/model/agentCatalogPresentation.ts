import { assetSearchText } from '@keeco/contracts';
import type { AvailableAgentGrant } from '@keeco/shared/api';
import type { Agent } from '@keeco/shared/api/types/agentLifecycle';

export type AgentSourceKind = NonNullable<Agent['sourceKind']>;
export type AgentInspectionStatus = NonNullable<Agent['inspectionStatus']>;
export type AgentEnvironmentStatus = NonNullable<Agent['environmentStatus']>;

const SOURCE_LABELS: Record<AgentSourceKind, string> = {
  native: '平台原生',
  git: 'Git 仓库',
  oci: 'OCI 镜像（已停用）',
  source: '源代码',
  template: '模板'
};

const INSPECTION_LABELS: Record<AgentInspectionStatus, { label: string; color?: string }> = {
  not_started: { label: '未检查' },
  running: { label: '检查中', color: 'processing' },
  passed: { label: '检查通过', color: 'success' },
  failed: { label: '检查失败', color: 'error' },
  blocked: { label: '策略未通过', color: 'error' },
  risk_accepted: { label: '风险已接受', color: 'warning' },
  not_applicable: { label: '不适用' }
};

const RELEASE_LABELS: Record<
  NonNullable<Agent['releaseStatus']>,
  { label: string; color?: string }
> = {
  not_released: { label: '未发布' },
  revoked: { label: '已撤销', color: 'error' },
  stable: { label: '稳定版已发布', color: 'success' },
  beta: { label: '测试版已发布', color: 'processing' },
  canary: { label: '灰度版已发布', color: 'warning' }
};

const ENVIRONMENT_LABELS: Record<AgentEnvironmentStatus, { label: string; color?: string }> = {
  platform: { label: '平台托管' },
  not_configured: { label: '未配置' },
  ready: { label: '已就绪', color: 'success' },
  needs_resolution: { label: '待完善', color: 'warning' },
  blocked: { label: '受阻', color: 'error' }
};

const GRANT_STATUS_LABELS = {
  enabled: { label: '已授权', color: 'success' },
  disabled: { label: '已停用', color: 'default' },
  suspended: { label: '已暂停', color: 'warning' }
} as const;

export function presentAgentSourceKind(kind: Agent['sourceKind']): string {
  if (!kind) return '平台原生';
  return SOURCE_LABELS[kind] ?? '其他来源';
}

export function presentAgentInspectionStatus(status: Agent['inspectionStatus']): {
  label: string;
  color?: string;
} {
  if (!status) return { label: '未检查' };
  return INSPECTION_LABELS[status] ?? { label: '检查状态未知' };
}

export function presentAgentEnvironmentStatus(status: Agent['environmentStatus']): {
  label: string;
  color?: string;
} {
  if (!status) return { label: '未配置' };
  return ENVIRONMENT_LABELS[status] ?? { label: '环境状态未知' };
}

export function presentAgentReleaseStatus(status: Agent['releaseStatus']): {
  label: string;
  color?: string;
} {
  return RELEASE_LABELS[status ?? 'not_released'] ?? { label: '发布状态未知' };
}

export function findAgentGrant(
  agentId: string,
  grants: AvailableAgentGrant[] | undefined
): AvailableAgentGrant | undefined {
  return (grants ?? []).find((entry) => entry.grant.agentId === agentId);
}

export function presentGrantVisibility(
  visibility: AvailableAgentGrant['grant']['visibility']
): string {
  if (visibility.scope === 'users') return `指定成员 · ${visibility.userIds.length} 人`;
  if (visibility.scope === 'private') return '仅所有者';
  return '全员';
}

export function presentAgentAuthorization(
  agentId: string,
  grants: AvailableAgentGrant[] | undefined
): { label: string; color?: string; detail?: string } {
  const grant = findAgentGrant(agentId, grants);
  if (!grant) {
    return { label: '未授权' };
  }
  const status = GRANT_STATUS_LABELS[grant.grant.status] ?? {
    label: '授权状态未知'
  };
  return {
    ...status,
    detail: presentGrantVisibility(grant.grant.visibility)
  };
}

export function presentCatalogRelease(status: Agent['releaseStatus']): string {
  if (status === 'stable') return '正式版已发布';
  return presentAgentReleaseStatus(status).label;
}

export function presentReleaseChannel(status: Agent['releaseStatus']): string {
  if (status === 'stable') return '正式版';
  if (status === 'beta') return '测试版';
  if (status === 'canary') return '灰度版';
  if (status === 'revoked') return '已撤销';
  return '尚未发布';
}

/** Catalog identity keeps the editing draft distinct from a published channel. */
export function presentCatalogSourceLine(agent: Agent): string {
  const source = presentAgentSourceKind(agent.sourceKind);
  if (agent.sourceKind === 'git') return `${source} · 固定提交`;
  if (agent.sourceKind === 'source') return `${source} · 导入尚未开放`;
  if (agent.sourceKind === 'oci') return source;
  if (!agent.releaseStatus || agent.releaseStatus === 'not_released') return `${source} · 草稿`;
  return `${source} · ${presentReleaseChannel(agent.releaseStatus)}`;
}

export function presentEditingStatus(input: {
  sourceLabel: string;
  draftVersion?: number;
  dirty?: boolean;
  publishedLabel: string;
}): string {
  return [
    input.sourceLabel,
    input.draftVersion ? `草稿修订 ${input.draftVersion}` : '新草稿',
    input.dirty ? '有未保存修改' : undefined,
    `当前正式版 ${input.publishedLabel}`
  ]
    .filter(Boolean)
    .join(' · ');
}

export function agentMatchesCatalog(
  agent: Agent,
  filter: { keyword: string; source: string; release: string }
): boolean {
  if (filter.source !== 'all' && (agent.sourceKind ?? 'native') !== filter.source) return false;
  if (filter.release !== 'all' && (agent.releaseStatus ?? 'not_released') !== filter.release)
    return false;
  return agentMatchesKeyword(agent, filter.keyword);
}

export function agentMatchesKeyword(agent: Agent, keyword: string): boolean {
  const query = keyword.trim().toLowerCase();
  if (!query) return true;
  const haystack = [assetSearchText(agent), agent.id, presentAgentSourceKind(agent.sourceKind)]
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}
