import type { MobileDeviceAction, MobilePermission } from '@keeco/contracts/mobile-device';
import type { ToolApprovalMode } from '@keeco/contracts';
import type { ReactNode } from 'react';

export const approvalFieldLabels: Record<string, string> = {
  reference: '业务编号',
  orderId: '订单号',
  note: '备注',
  path: '文件',
  title: '标题',
  method: '方法',
  branch: '分支',
  head: '来源分支',
  base: '目标分支',
  repo: '代码仓库',
  repository: '代码仓库',
  filePath: '文件',
  url: '网址',
  query: '搜索',
  request: '任务内容',
  command: '命令',
  cmd: '命令',
  cwd: '目录',
  content: '内容',
  text: '内容',
  message: '内容',
  expectedVersion: '文件版本',
  oldString: '查找文字',
  newString: '替换为',
  replaceAll: '替换全部匹配内容'
};

export interface ApprovalRequest {
  itemId: string;
  runId: string;
  callId: string;
  requestDigest: string;
  action: string;
  provider?: string;
  fields?: { label: string; value: string }[];
  unavailable?: boolean;
  executor?: string;
  target?: string;
  category: string;
  mode?: ToolApprovalMode;
  reason: string;
  changes: string[];
  reviewIdentifiers?: { label: string; value: string }[];
  device?: {
    operation?: MobileDeviceAction;
    readAccess?: { capability: string; pageSize?: number };
    clock?: { time: string; caption: string; handoff?: boolean };
    settingsPermission?: MobilePermission;
    captureKind?: 'photo' | 'video';
    reviewNote?: string;
    icon: 'chat' | 'profile' | 'calendar' | 'mobile';
    confirmLabel?: string;
    message?: string;
    fields: { label: string; value: string; masked?: string; clock?: true; returnedData?: true }[];
    hint: string;
  };
  fileChange?: { before: string | null; after: string };
  fileContent?: string;
  contentLabel?: string;
  /** Changes beyond the ones listed. */
  more: number;
}

export interface PermissionLevelOwner {
  scopeKey: string;
  permission: ToolApprovalMode;
  permissionPending?: boolean;
  sessionId?: string;
  permissionStatus?: 'unconfirmed' | 'remote';
  permissionOpen: boolean;
  setPermissionOpen(open: boolean): void;
  fullAccessConfirmOpen: boolean;
  setFullAccessConfirmOpen(open: boolean): void;
  onPermissionChange(mode: ToolApprovalMode): void;
  onOpenPermissionDocs?: () => void;
}

export interface ApprovalCardOwner {
  scopeKey: string;
  request: ApprovalRequest;
  inline?: boolean;
  pager: ReactNode;
  busy: boolean;
  error?: string;
  allowTaskPermission: boolean;
  onDecide(decision: 'approved' | 'rejected' | 'task', offerDigest?: string): void;
}

declare module '@keeco/client-ui' {
  interface SlotMap {
    'session.composer.permission-level': {
      kind: 'single';
      scope: 'session-maybe';
      owner: PermissionLevelOwner;
    };
    'session.approval-card': { kind: 'single'; scope: 'session-maybe'; owner: ApprovalCardOwner };
    'permission.records': {
      kind: 'keyed';
      scope: 'session-maybe';
      owner: { scopeKey: string; sessionId?: string | undefined };
    };
  }
}

export const isPermissionSlot = (name: string) =>
  name === 'session.composer.permission-level' || name === 'session.approval-card';

export const approvalOptionsKey = (runId: string, callId: string, digest: string) =>
  `${runId}:${callId}:${digest}`;
