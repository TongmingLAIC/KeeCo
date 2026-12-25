import type { WorkflowSpec } from '@keeco/contracts/graph-definition';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { Workflow } from '@keeco/shared/api/types/workflow';
import { presentWorkflowReleaseStatus } from './workflowListPresentation';

const SCHEMA_TYPE_LABELS: Record<string, string> = {
  string: '文本',
  number: '数字',
  integer: '整数',
  boolean: '布尔',
  object: '对象',
  array: '列表',
  null: '空值'
};

const TRIGGER_LABELS: Record<string, string> = {
  manual: '手动',
  conversation: '对话',
  agentCall: '智能体调用',
  http: 'HTTP',
  schedule: '定时',
  event: '事件',
  queue: '队列',
  webhook: 'Webhook'
};

function schemaForReference(spec: WorkflowSpec, schemaRef: string) {
  const name = schemaRef.match(/^#\/schemas\/([^/]+)$/)?.[1];
  if (!name) return undefined;
  return spec.graph.schemas.find((schema) => schema.name === name)?.schema;
}

function schemaTypeLabel(schema: { type: string; items?: { type: string } }): string {
  if (schema.type === 'array') {
    const item = schema.items ? SCHEMA_TYPE_LABELS[schema.items.type] : undefined;
    return item ? interfaceCopy('{{v0}}列表', { v0: interfaceCopy(item) }) : interfaceCopy('列表');
  }
  const label = SCHEMA_TYPE_LABELS[schema.type];
  return label ? interfaceCopy(label) : interfaceCopy('未知类型');
}

export function presentWorkflowSchemaFields(spec: WorkflowSpec, schemaRef: string) {
  const schema = schemaForReference(spec, schemaRef);
  if (!schema) return interfaceCopy('尚未定义');
  if (schema.type !== 'object' || schema.properties.length === 0) {
    return schemaTypeLabel(schema);
  }
  return schema.properties.map((property) => ({
    name: property.name,
    type: schemaTypeLabel(property.schema),
    required: schema.required.includes(property.name)
  }));
}

export function presentWorkflowTriggers(spec: WorkflowSpec): string[] {
  if (spec.triggerContract.triggers.length === 0) return [interfaceCopy('尚未配置')];
  return spec.triggerContract.triggers.map((trigger) => {
    const label = interfaceCopy(TRIGGER_LABELS[trigger.kind] ?? '其他触发方式');
    if (trigger.kind === 'http') return `${label} · ${trigger.http.method} ${trigger.http.path}`;
    if (trigger.kind === 'schedule') return `${label} · ${trigger.schedule.cron}`;
    if (trigger.kind === 'webhook') return `${label} · ${trigger.webhook.path}`;
    return label;
  });
}

export function presentWorkflowCanvasMeta(input: {
  scopeName?: string;
  draftVersion?: number;
  issueCount: number;
  authoredNodeCount: number;
  releaseStatus?: Workflow['releaseStatus'];
}): string {
  const scope = input.scopeName?.trim();
  const check =
    input.authoredNodeCount === 0
      ? interfaceCopy('尚未编排')
      : input.issueCount > 0
        ? interfaceCopy('{{v0}} 项待处理', { v0: input.issueCount })
        : interfaceCopy('检查通过');
  const release =
    !input.releaseStatus || input.releaseStatus === 'not_released'
      ? '尚未发布'
      : presentWorkflowReleaseStatus(input.releaseStatus).label;
  return [
    scope ? interfaceCopy('{{scope}}资源', { scope }) : undefined,
    input.draftVersion != null
      ? interfaceCopy('草稿修订 {{version}}', { version: input.draftVersion })
      : undefined,
    check,
    interfaceCopy(release)
  ]
    .filter((part) => part)
    .join(' · ');
}
