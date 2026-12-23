import type { SessionActivity, SessionItemView } from '@keeco/contracts';
import type { ApprovalRequest } from './permissionControl';
import type { RecordValue } from './callValues';

export type ApprovalDescription = Omit<
  ApprovalRequest,
  'itemId' | 'runId' | 'callId' | 'requestDigest' | 'mode'
> & { inheritMode?: boolean };

export interface CallApproval {
  tool: unknown;
  item: SessionItemView;
  items: readonly SessionItemView[];
  view: {
    identity: string;
    label: string;
    technical: unknown;
    input: unknown;
    truncated: boolean;
  };
  reason: string;
}

export interface ApprovalPresentation {
  describe(context: CallApproval): ApprovalDescription | undefined;
  allowTaskPermission?(request: ApprovalRequest): boolean;
  outcome?(tool: unknown, output: unknown, ref: unknown): string | undefined;
  explanation?(request: ApprovalRequest, approval: RecordValue | undefined): boolean;
}

export interface SavedProjectFile {
  itemId: string;
  path: string;
  version: number;
  digest: string;
}

export interface CallFilePreview {
  name: string;
  path: string;
  links: { preview: string; download: string; label: string };
}

export type ToolMetadata = {
  savedFile?(itemId: string, result: unknown): SavedProjectFile | undefined;
  preview?(fields: RecordValue | undefined): CallFilePreview | undefined;
  changedPath?(result: RecordValue | undefined, args: RecordValue | undefined): string | undefined;
  readPath?(path: string | undefined): string | undefined;

  clause?: 'change' | 'explore' | 'run';
  file?: 'read' | 'write' | 'remove' | 'edit' | 'list';
  category?: string;
  activity?: SessionActivity['action'];
  label?: string;
  temporaryLabel?: string;
  skill?: boolean;
  preserveCategory?: boolean;
  matches?(result: RecordValue | undefined, language: string): string | undefined;
  hideActivityTarget?: boolean;
  contents?(
    input: unknown,
    output: unknown,
    language: string
  ): {
    input: unknown;
    output: unknown;
    surfaceStreams?: string[];
    surfaceActions?: { label: string; ttlMs?: number }[];
  };
  failed?(value: RecordValue | undefined): boolean;
  publicFailure?(name: unknown, error: unknown): string | undefined;
};

export interface CallPresentation {
  tools?: Readonly<Record<string, ToolMetadata>>;
  mcpAlias?(
    tool: string,
    operation: string | undefined,
    language: string
  ): { operation: string; label?: string } | undefined;
  category?(identity: string): string | undefined;
  provider?(provider: string, language: string): string | undefined;
  operation?(provider: string, operation: string, language: string): string | undefined;
  fallback?(tool: string | undefined, language: string): string | undefined;
  activityNotice?(payload: unknown, context: 'plan' | 'call'): string | undefined;
  status?(
    payload: RecordValue,
    language: string
  ): { completed: boolean; label: string } | undefined;
  safeInput?(
    identities: readonly unknown[],
    input: unknown
  ): { input: unknown; target: string | undefined } | undefined;
  failure?(
    identity: string,
    error: unknown,
    code: string | undefined,
    authorizationFailure: (error: unknown, code?: string) => boolean
  ): { message: string; localFileAction?: string } | undefined;
  outcome?(context: {
    tool: string | undefined;
    identity: string;
    external: boolean;
    value: RecordValue | undefined;
    ref: unknown;
    language: string;
  }):
    | {
        status?: 'failed' | 'cancelled' | 'unknown' | undefined;
        handedOff?: boolean;
        label?: string | undefined;
        tone?: 'warning' | 'error' | undefined;
      }
    | undefined;
}
