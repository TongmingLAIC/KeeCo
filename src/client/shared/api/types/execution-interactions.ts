import type { CollaborationGrant } from './conversation-execution';

export interface CollaborationRunApprovalActionView {
  label: string;
  decisionKey: string;
  decisionDigest: string;
}

export interface CollaborationRunApprovalRequestView {
  type: 'approval_request';
  status: 'pending';
  interactionId: string;
  title: string;
  description: string;
  risk?: string;
  scope?: 'operation' | 'run';
  stepId?: string;
  review?: {
    operation: string;
    target?: string;
    preview?: string;
    previewTruncated?: boolean;
  };
  details: Array<{ label: string; value: string }>;
  expectedVersion: number;
  approve: CollaborationRunApprovalActionView;
  reject: CollaborationRunApprovalActionView;
}

export interface DecideCollaborationRunApprovalRequest {
  interactionId: string;
  approved: boolean;
  decisionKey: string;
  decisionDigest: string;
  expectedVersion: number;
}

export interface CollaborationRunInputRequestView {
  type: 'input_request';
  status: 'pending';
  interactionId: string;
  stepId: string;
  agentName: string;
  prompt: string;
  options: string[];
  selectionMode?: 'single' | 'multiple';
  description?: string;
  allowOther?: boolean;
  expectedVersion: number;
  /** Original persisted question time, independent of later run updates. */
  requestedAt?: string;
  deadline: string;
}

export interface ProvideCollaborationRunInputRequest {
  result?: HumanInputResult;
  interactionId: string;
  answer: string;
  expectedVersion: number;
  attachmentIds?: string[];
  source?: 'composer' | 'form';
  userMessage?: string;
  grants?: CollaborationGrant[];
}

export interface HumanInputResult {
  version: '1';
  schemaId: string;
  answers: Record<
    string,
    {
      value?: string | string[];
      other?: string;
      note?: string;
      unavailable?: boolean;
    }
  >;
}

export interface CollaborationRunInputResultView {
  interactionId: string;
  prompt: string;
  answer: string;
  result?: HumanInputResult;
  /** Durable identity of the user who submitted the answer. */
  answeredBy?: string;
  requestedAt: string;
  completedAt: string;
}

/** Settled information-collection receipt projected as readonly history (spec 6.1). */
export interface CollaborationInputHistoryView {
  interactionId: string;
  /** Empty for Host-initiated information collection. */
  stepId: string;
  agentName: string;
  prompt: string;
  options: string[];
  answer: string;
  answeredBy: string;
  requestedAt: string;
  answeredAt: string;
  state: 'submitted' | 'expired' | 'cancelled';
}

/** Decided approval projected as readonly history; the request snapshot is preserved as answered. */
export interface CollaborationApprovalHistoryView {
  type: 'approval_request';
  interactionId: string;
  status: 'approved' | 'rejected';
  scope: 'run' | 'operation';
  stepId: string;
  title: string;
  description: string;
  risk?: string;
  details: Array<{ label: string; value: string }>;
  review?: {
    operation: string;
    target?: string;
    preview?: string;
    previewTruncated?: boolean;
  };
  /** The decision only; approval does not assert the operation succeeded. */
  approved: boolean;
  decidedBy: string;
  decidedAt?: string;
}

export interface AgentAttachmentView {
  originalFile?: true;
  nativeInputReady?: boolean;
  textExtractionStatus?: 'ready' | 'failed' | 'not_required';
  id: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  contentDigest: string;
  parseDigest?: string;
  storedCharacters?: number;
  extractedCharacters: number;
  truncated: boolean;
  status: 'pending' | 'ready' | 'partial' | 'failed';
  parseDiagnostic?: string;
  parseRoute?: string;
  preview?: string;
  content?: string;
  createdAt: string;
}

export interface AgentAttachmentTextWindow {
  id: string;
  contentDigest: string;
  parseDigest: string;
  parseStatus: AgentAttachmentView['status'];
  extractedCharacters: number;
  storedCharacters: number;
  sourceTruncated: boolean;
  offset: number;
  nextOffset: number;
  /** Not produced by the server — the wire signals the end via nextOffset 0. */
  hasMore?: boolean;
  content: string;
}
