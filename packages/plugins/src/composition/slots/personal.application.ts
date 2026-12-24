import type { RunRecord } from '@keeco/agent-runtime';
import type {
  ApplicationInvocation,
  NativeToolDispatchReference,
  Principal
} from '@keeco/contracts';
import type { Context } from '@keeco/cordis';
import type { AuthorizationPortService } from '@keeco/identity';
import type { SqliteDatabase } from '@keeco/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { LocalActor, LocalPluginAdmission } from '@keeco/plugin-platform/composition/portable';
import type { PluginRegistration } from '../mount.js';
import type { NotificationSink } from './notification.delivery.js';
import type { PersonalSharedServices } from './personal.shared.js';

export interface PersonalApplicationHost {
  platform: 'desktop' | 'mobile';
  database: SqliteDatabase;
  admission: LocalPluginAdmission;
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  owner(): Promise<(LocalActor & { deviceId: string }) | null>;
  actor(request: FastifyRequest): { tenantId: string; userId: string } | null;
  principal(request: FastifyRequest): Principal | null;
  policy<T>(ownerId: string, capability: string, action: () => Promise<T>): Promise<T>;
}

export interface PersonalApplicationService {
  registration: PluginRegistration;
  shared?: Partial<PersonalSharedServices>;
  notify?: NotificationSink;
  dispose(): void | Promise<void>;
  routes?(app: FastifyInstance): void;
  tools?(
    context: Context,
    authorize: (
      run: RunRecord,
      capability: string,
      input: Record<string, unknown>,
      native?: NativeToolDispatchReference
    ) => Promise<{ ownerId: string; invocation: Extract<ApplicationInvocation, { kind: 'agent' }> }>
  ): BuiltinToolContribution[];
}

export interface PersonalApplication {
  domain: string;
  destination: string | ((capability: string) => string);
  producer?: boolean;
  policyAliases?: boolean;
  capabilities?: readonly string[];
  open?(host: PersonalApplicationHost): Promise<PersonalApplicationService | undefined>;
}
