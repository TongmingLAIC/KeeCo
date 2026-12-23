import type { SessionItemView } from '@keeco/contracts';
import type { RecordValue } from './callValues';

export interface RecordedToolReceipt {
  parameters: RecordValue;
  output: unknown;
  document?: {
    targetId?: string | undefined;
    documentId?: string | undefined;
    name?: string | undefined;
  };
}

export interface RecordedToolView {
  input: unknown;
  output: unknown;
  subject?: string | undefined;
  documentFacts?: Record<string, string | number> | undefined;
  documentText?: string | undefined;
  renderPreview?:
    | {
        attachmentId: string;
        mediaType: string;
        sizeBytes: number;
        digest: string;
      }
    | undefined;
  rowDisplay?: {
    category?: string | undefined;
    structured: boolean;
    facts?: { title: string; items: { key: string; text: string | number }[] } | undefined;
    body?: { title: string; text: string } | undefined;
  };
}

export interface RecordedFileVersion {
  resourceId: string;
  versionRef: string;
  digest: string;
  localFile?: { documentId: string; name: string; sizeBytes?: number };
}

export interface RecordedTool {
  tools: readonly string[];
  decode(payload: RecordValue): RecordedToolReceipt | undefined;
  label?(operation: string | undefined, language: string): string;
  present?(
    input: unknown,
    output: unknown,
    operation: string | undefined,
    status: string,
    language: string
  ): RecordedToolView;
  inputPresentation?(input: unknown, language: string): unknown;
  requestFailure?(error: unknown, language: string): string | undefined;
  providerName?(name?: string): string | undefined;
  failure?(message: string, failureCode?: string): string | undefined;
  sourceLabel?(kind: string): string | undefined;
  draft?(tool: string): { fileWrite: boolean; contentKey?: string; showTarget?: boolean };
  targetName?(item: SessionItemView, items: readonly SessionItemView[]): string | undefined;
  fileVersion?(item: SessionItemView): RecordedFileVersion | undefined;
  messageLabel?(payload: RecordValue): string | undefined;
  approval?(
    item: SessionItemView,
    items: readonly SessionItemView[],
    view: { input: unknown; subject?: string; identity: string }
  ):
    | { category: string; target?: string | undefined; changes: string[]; effect?: string }
    | undefined;
}
