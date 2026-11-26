import type { ToolApprovalMode } from '@keeco/contracts';

export const agentPermissionLabels = {
  always_ask: '始终询问',
  on_demand: '变更前确认',
  on_risk: '自动审查',
  full_access: '完全访问'
} as const satisfies Record<ToolApprovalMode, string>;

export const agentPermissionOptions: ReadonlyArray<{
  value: ToolApprovalMode;
  label: string;
  hint: string;
}> = [
  {
    value: 'always_ask',
    label: agentPermissionLabels.always_ask,
    hint: '每次使用工具前先问你。会话内部操作可以直接进行。'
  },
  {
    value: 'on_demand',
    label: agentPermissionLabels.on_demand,
    hint: '读取信息可以直接进行。新建、修改、删除或向外发送信息前先问你。'
  },
  {
    value: 'on_risk',
    label: agentPermissionLabels.on_risk,
    hint: '常规读取直接进行。KeeCo 会评估变更或对外操作的风险，再决定放行、请你确认或阻止。'
  },
  {
    value: 'full_access',
    label: agentPermissionLabels.full_access,
    hint: '在当前任务可访问的范围内直接执行。系统要求确认时仍会问你。'
  }
];

export const permissionLevelsBoundary = '所有级别都受资源权限和安全规则限制。';
