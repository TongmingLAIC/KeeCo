import type { AppConfig } from '@keeco/config';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { StorageEngine, SqliteDriverPort } from '@keeco/storage/driver';
import type { CapabilityPermissionPort } from '@keeco/plugin-permissions';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { Composition } from '../mount.js';

type Actor = { userId: string; tenantId: string };
export interface KnowledgeWriter {
  createDocument(
    actor: Actor & { permissions: readonly string[] },
    base: string,
    input: {
      knowledgeBaseId: string;
      uploaderUserId: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
      checksum: string;
      data: Buffer;
    }
  ): Promise<{ id: string }>;
  syncDocumentProgress(
    actor: Actor & { permissions: readonly string[] },
    id: string
  ): Promise<{ status: string; name: string }>;
}
export interface KnowledgeProvider<Service> {
  localWriter(engine: StorageEngine, config: AppConfig['knowledge']): KnowledgeWriter | null;
  open(engine: StorageEngine, config: AppConfig['knowledge']): Service;
  personal(options: {
    database: SqliteDriverPort;
    config: AppConfig['knowledge'];
    permissions: CapabilityPermissionPort | null | undefined;
    composition: Pick<Composition, 'mount'>;
    onPollError(error: unknown): void;
  }): Promise<{ service: Service; tools: readonly BuiltinToolContribution[] }>;
  routes(
    app: FastifyInstance,
    host: {
      actor(request: FastifyRequest): Actor | null;
      permits(actor: Actor, permission: string): Promise<boolean>;
    },
    service: Service | null,
    resourceActors: (request: FastifyRequest) => readonly Actor[] | null
  ): void;
}
