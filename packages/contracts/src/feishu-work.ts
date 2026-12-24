import type { FeishuPermissionReport } from './feishu-permissions.js';
import { z } from 'zod';

const id = z.uuidv7();
const token = z.string().trim().min(1).max(160);
const purchase = z.strictObject({
  connectionId: id,
  definitionCode: token,
  orderField: token,
  amountField: token,
  spreadsheetToken: token,
  range: token
});
export const feishuWorkSettingsSchema = z
  .strictObject({
    installationId: id,
    connectionId: id,
    chatIds: z.array(z.string().regex(/^oc_[\w-]{1,100}$/)).max(8),
    mail: z.enum(['off', 'unread', 'inbox']),
    approvals: z.boolean(),
    purchase: purchase.optional(),
    modelId: z.string().trim().min(1).max(512),
    leadMinutes: z.int().min(0).max(10080),
    timezone: z
      .string()
      .min(1)
      .max(128)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: value });
          return true;
        } catch {
          return false;
        }
      }),
    briefTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    notify: z.boolean()
  })
  .refine(
    (v) =>
      (v.chatIds.length || v.mail !== 'off' || v.approvals) &&
      new Set(v.chatIds).size === v.chatIds.length &&
      (!v.purchase || (v.approvals && v.purchase.amountField !== v.purchase.orderField))
  );
export type FeishuWorkSettings = z.infer<typeof feishuWorkSettingsSchema>;
export interface FeishuWorkRecord {
  source: 'chat' | 'mail' | 'approval';
  id: string;
  scope: string;
  at: string;
  text: string;
  title?: string;
  thread?: string;
  deleted?: boolean;
  instanceCode?: string;
  definitionCode?: string;
  mine?: boolean;
  status?: string;
  form?: string;
  budget?: string[][];
}
export interface FeishuWorkCoverage {
  source: string;
  checkedAt: string;
  read: number;
  complete: boolean;
  gaps: string[];
}
export interface FeishuWorkRead {
  records: FeishuWorkRecord[];
  coverage: FeishuWorkCoverage[];
  cursors: Record<string, string>;
}
export interface FeishuWorkFinding {
  key: string;
  title: string;
  level: 'urgent' | 'today' | 'waiting' | 'info' | 'resolved';
  summary: string;
  reason: string;
  action: string;
  draft?: string;
  dueAt?: string;
  reviewAt?: string;
  refs: { source: FeishuWorkRecord['source']; id: string; scope: string; label: string }[];
  gaps: string[];
}
export interface FeishuWorkCard extends FeishuWorkFinding {
  id: string;
  revision: number;
  updatedAt: string;
  itemId?: string;
  state: 'candidate' | 'open' | 'waiting' | 'done' | 'dismissed';
}
export interface FeishuWorkView {
  managedItemIds?: string[];
  enabled: boolean;
  revision: number;
  settings?: FeishuWorkSettings;
  updatedAt?: string;
  checkedAt?: string;
  coverage: FeishuWorkCoverage[];
  findings: FeishuWorkCard[];
  error?: string;
  running: boolean;
  briefAt?: string;
}
export interface FeishuWorkPreview {
  previewId: string;
  coverage: FeishuWorkCoverage[];
  findings: FeishuWorkFinding[];
}

export const feishuWorkSources = {
  chat: {
    label: '群聊搜索和群消息',
    scopes: ['im:chat:read', 'im:message.group_msg:get_as_user', 'im:message:readonly']
  },
  mail: {
    label: '邮件列表、主题、正文和地址',
    scopes: [
      'mail:user_mailbox.message:readonly',
      'mail:user_mailbox.message.subject:read',
      'mail:user_mailbox.message.body:read',
      'mail:user_mailbox.message.address:read'
    ]
  },
  approval: {
    label: '我的审批任务和实例详情',
    scopes: ['approval:task:read', 'approval:instance:read']
  }
};
export type FeishuWorkSource = keyof typeof feishuWorkSources;

export function feishuWorkAccess(
  report: FeishuPermissionReport,
  selected: readonly FeishuWorkSource[]
) {
  const granted = report.account?.scopes ?? [];
  const missing = selected
    .flatMap((source) => feishuWorkSources[source].scopes)
    .filter((scope) => !granted.includes(scope));
  const modules = new Map<string, string>();
  let unavailable = false;
  function read(name: string, scope: string) {
    const tool = report.mcpCatalog?.find(
      (item) =>
        item.name === name &&
        item.risk === 'read' &&
        item.id.startsWith('mcp-catalog-') &&
        item.scopes.some((group) => group.length === 1 && group[0] === scope)
    );
    if (tool) modules.set(tool.id, tool.title);
    else unavailable = true;
  }
  if (selected.includes('chat')) {
    modules.set('mcp-chats', '搜索群聊');
    modules.set('mcp-messages', '查看消息和会话历史');
    if (granted.includes('im:message.p2p_msg:get_as_user')) read('im.chats.get', 'im:chat:read');
  }
  if (selected.includes('mail')) modules.set('mcp-mail', '查看邮件');
  if (selected.includes('approval')) {
    read('approval.tasks.query', 'approval:task:read');
    read('approval.instances.get', 'approval:instance:read');
  }
  const enable = [...modules].filter(([id]) => report.account?.disabledModules?.includes(id));
  return { missing, enable, unavailable };
}
