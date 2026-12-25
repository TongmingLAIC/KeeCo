import type { RunRecord } from '@keeco/agent-runtime';
import type { ArtifactMetaStore, ArtifactService } from '@keeco/artifacts';
import type { ApplicationInvocation, NativeToolDispatchReference } from '@keeco/contracts';
import type { Context } from '@keeco/cordis';
import type { DocumentAttachment } from '@keeco/document';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { LocalActor, LocalPluginAdmission } from '@keeco/plugin-platform/composition/portable';
import type { PluginRegistration } from '../mount.js';

export interface MaterialGuard {
  guards(actor: LocalActor, key: string, createdBy: string | null): SqliteStatement[];
  withRead<T>(actor: LocalActor, action: () => Promise<T>): Promise<T>;
  assertTransferable(): void;
}

export interface MaterialPublication {
  db: SqliteDatabase;
  artifacts: ArtifactService;
  meta: ArtifactMetaStore;
  owner(): Promise<LocalActor | null>;
  sessionGuards(actor: LocalActor, sessionId: string, write: boolean): SqliteStatement[];
  publish(
    actor: LocalActor,
    namespace: string,
    attachment: DocumentAttachment
  ): Promise<DocumentAttachment>;
}

export interface PersonalMaterial {
  domain: string;
  install(
    host: MaterialPublication & {
      app: FastifyInstance;
      context: Context;
      admission: LocalPluginAdmission;
      mount(registration: PluginRegistration): Promise<void>;
      policy<T>(ownerId: string, permission: string, action: () => Promise<T>): Promise<T>;
      account(request: FastifyRequest): string | undefined;
      activate(request: FastifyRequest): Promise<boolean>;
      authorizeSession(request: FastifyRequest, sessionId: string): Promise<void>;
      withFileImport<T>(
        request: FastifyRequest,
        action: (actor: LocalActor) => Promise<T>
      ): Promise<T>;
      unavailable(label: string): Error;
    }
  ): Promise<MaterialGuard>;
  tools?(
    context: Context,
    authorize: (
      run: RunRecord,
      capability: string,
      input: Record<string, unknown>,
      native?: NativeToolDispatchReference
    ) => Promise<{ ownerId: string; invocation: ApplicationInvocation }>
  ): BuiltinToolContribution[];
}
