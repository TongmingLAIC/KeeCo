import type { RunRecord } from '@keeco/agent-runtime';
import type { SessionItemView } from '@keeco/contracts';
import type { DocumentConsumerGuard } from '@keeco/document';
import type { CapabilityPermissionPort } from '@keeco/plugin-permissions';
import type {
  PgSessionDelegationStore,
  ProjectActor,
  ProjectMaterialStore,
  ProjectRepository,
  SessionAdmissionStore,
  SessionProjectionStore,
  SessionStore,
  SessionTenantScope
} from '@keeco/session';
import type { StorageEngine } from '@keeco/storage/driver';
import type { Pool } from 'pg';

export interface ManagementPort {
  execute(
    operation: string,
    raw: Record<string, unknown>,
    run: RunRecord,
    callId: string,
    signal?: AbortSignal,
    declared?: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
}

export interface ManagementHost {
  pool?: Pool;
  services?: {
    projects: ProjectRepository;
    materials?: ProjectMaterialStore;
    sessions: SessionStore & SessionProjectionStore;
    questions: Pick<PgSessionDelegationStore, 'listQuestions'>;
    admission: SessionAdmissionStore;
    engine: StorageEngine;
  };
  permissions: CapabilityPermissionPort;
  documents?: {
    readDocument(
      actor: ProjectActor,
      documentId: string,
      version: number
    ): Promise<{ version: number; digest: string; format: string; sourceName: string }>;
  };
  documentAccess?: DocumentConsumerGuard;
  reconcileMessages(scope: SessionTenantScope, sessionId: string): Promise<void>;
  hydrateMessages?(scope: SessionTenantScope, items: SessionItemView[]): Promise<SessionItemView[]>;
}

export interface ManagementProvider {
  create(options: ManagementHost): ManagementPort;
}
