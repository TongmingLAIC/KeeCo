import type { ExecutionTarget, PluginOperationExecutor } from '@keeco/agent-runtime';
import type { ArtifactService } from '@keeco/artifacts';
import type { RunStatus } from '@keeco/contracts';
import type { Context, Fiber } from '@keeco/cordis';
import type {
  AttachmentReader,
  AttachmentTextExtraction,
  DocumentActor,
  DocumentAttachmentsPort,
  DocumentStore
} from '@keeco/document';
import type { MonitorService } from '@keeco/monitor';
import type { Pool } from 'pg';
import type { CompositionPatch } from '@keeco/plugin-platform/composition/portable';
import type { RuntimePluginControls } from '@keeco/plugin-platform/composition/portable';
import type { Composition } from '../mount.js';

export interface WebDocumentService extends AttachmentReader {
  readonly released: boolean;
  extractAttachmentText(
    actor: DocumentActor,
    attachmentId: string
  ): Promise<AttachmentTextExtraction>;
  invokeWithContext(
    context: {
      actor: DocumentActor;
      installationId: string;
      callId: string;
      turnId: string;
      source: 'human' | 'model';
    },
    operation: string,
    body: string,
    key: string
  ): Promise<unknown>;
}

export type DocumentVersionPropagation = (commit: {
  documentId: string;
  previousVersion: number;
  version: number;
  digest: string;
  actor: DocumentActor;
  receiptRef: string;
  partial: boolean;
}) => Promise<void>;

export interface WebDocumentContext<Skills> {
  pool: Pool | null;
  runtime: { composition: Pick<Composition, 'mount'>; context: Context };
  monitor: Pick<MonitorService, 'record'>;
  documentStore: DocumentStore;
  documentAttachments: DocumentAttachmentsPort;
  skills: Skills | null;
  artifacts: ArtifactService | null;
  runtimePluginControls: RuntimePluginControls | null;
  versionPropagation(): DocumentVersionPropagation | null;
  readRun?(
    actor: DocumentActor,
    runId: string
  ): Promise<{ sessionId: string; status: RunStatus } | null>;
  patches?: readonly CompositionPatch[];
}

export interface WebDocumentInstallation {
  service: WebDocumentService;
  executor: PluginOperationExecutor;
  fiber: Fiber;
  target: ExecutionTarget | null;
  writes: { list(actor: DocumentActor, sessionId: string): Promise<readonly unknown[]> } | null;
}

export type WebDocumentContribution<Skills> = (
  context: WebDocumentContext<Skills>
) => Promise<WebDocumentInstallation>;
