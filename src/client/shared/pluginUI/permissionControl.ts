import type { MobileDeviceAction, MobilePermission } from '@keeco/contracts/mobile-device';
import type { ToolApprovalMode } from '@keeco/contracts';
import type { ReactNode } from 'react';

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
  device?: {
    operation?: MobileDeviceAction;
    settingsPermission?: MobilePermission;
    icon: 'chat' | 'profile' | 'calendar' | 'mobile';
    message?: string;
    fields: { label: string; value: string; masked?: string }[];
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
