import type {
  KnowledgeBaseKind,
  KnowledgeBaseStatus,
  KnowledgeDocumentStatus,
  KnowledgeScope,
  KnowledgeVisibility
} from '@keeco/shared/api/types/knowledge';

export const knowledgeKindLabels: Record<KnowledgeBaseKind, string> = {
  vector: '向量',
  fulltext: '全文'
};

export function knowledgeKindLabel(kind: string): string {
  return knowledgeKindLabels[kind as KnowledgeBaseKind] ?? '其他知识库类型';
}

export const knowledgeScopeLabels: Record<KnowledgeScope, string> = {
  self: '个人知识库',
  tenant: '企业知识库'
};

export const visibilityLabels: Record<KnowledgeVisibility, string> = {
  tenant: '企业共享',
  private: '个人私有'
};

export const baseStatusLabels: Record<KnowledgeBaseStatus, string> = {
  ready: '可用',
  provisioning: '配置中',
  failed: '失败',
  disabled: '已停用'
};

export function baseStatusLabel(status: string): string {
  return baseStatusLabels[status as KnowledgeBaseStatus] ?? '状态未知';
}

export function visibilityLabel(visibility: string): string {
  return visibilityLabels[visibility as KnowledgeVisibility] ?? '可见范围未知';
}

export const baseStatusTagColors: Record<KnowledgeBaseStatus, string> = {
  ready: 'green',
  provisioning: 'gold',
  failed: 'red',
  disabled: 'default'
};

export const documentStatusLabels: Record<KnowledgeDocumentStatus, string> = {
  uploading: '上传中',
  uploaded: '已上传',
  parsing: '处理中',
  indexed: '可搜索',
  failed: '失败',
  deleted: '已删除'
};

export function documentStatusLabel(status: string): string {
  return documentStatusLabels[status as KnowledgeDocumentStatus] ?? '状态未知';
}

export const documentStatusTagColors: Record<KnowledgeDocumentStatus, string> = {
  uploading: 'default',
  uploaded: 'blue',
  parsing: 'gold',
  indexed: 'green',
  failed: 'red',
  deleted: 'default'
};

/** Mirrors the backend upload MIME whitelist (transport/http handler). */
export const allowedDocumentMimeTypes = [
  'text/plain',
  'text/markdown',
  'text/html',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/json'
];

export const maximumUploadBytes = 30 * 1024 * 1024;

const friendlyDocumentTypes: Record<string, string> = {
  'text/plain': 'TXT',
  'text/markdown': 'Markdown',
  'text/html': 'HTML',
  'application/pdf': 'PDF',
  'application/msword': 'Word',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
  'application/vnd.ms-excel': 'Excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel',
  'application/vnd.ms-powerpoint': 'PPT',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PPT',
  'application/json': 'JSON'
};

function normalizeMimeType(mimeType: string): string {
  // Drop MIME parameters (`; charset=utf-8`) and compare the essence case-insensitively.
  const [essence] = mimeType.split(';', 1);
  return essence.trim().toLowerCase();
}

export function documentTypeLabel(mimeType: string): string {
  return friendlyDocumentTypes[normalizeMimeType(mimeType)] ?? mimeType;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const text = (bytes / 1024).toFixed(1);
    if (Number(text) < 1024) return `${text} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const workflowUsageSourceLabels: Record<string, string> = {
  input: '节点输入引用',
  binding: '插件绑定引用'
};

export function workflowUsageSourceLabel(source: string): string {
  return workflowUsageSourceLabels[source] ?? '其他引用方式';
}

export function engineTypeLabel(engineType: string): string {
  if (!engineType) return '未配置';
  return engineType === 'ragflow' ? 'RAGFlow' : '其他引擎';
}
