import type { Plugin } from '@keeco/cordis';
import type {
  AppStoreOperation,
  AppStorePlan,
  Principal,
  FeishuWorkFinding,
  FeishuWorkRecord,
  FeishuWorkSettings,
  appStoreFeishuPlatformSchema
} from '@keeco/contracts';
import type {
  AuthorizedFetch,
  ConnectionsHost,
  ConnectionInvocationService,
  ConnectionCoreStore,
  EgressService
} from '@keeco/connections';
import type { ChannelContent, OutboundDelivery } from '@keeco/channels';
import type { CredentialStore } from '@keeco/credentials';
import type { AuthorizationPortService } from '@keeco/identity';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { CalendarInstallation } from '../../libraries/calendar/installation.js';
import type { PluginResourceServices } from '../plugin-resources.js';
import type { PluginRegistration } from '../mount.js';
type Owner = Extract<Principal, { kind: 'account' | 'local-owner' }>;
export type CollaborationPermissions = {
  principalOf(request: FastifyRequest): Principal | null;
  capture(principal: Owner, installationId: string): Promise<() => Promise<void>>;
  connections: ConnectionsHost;
  core: ConnectionCoreStore;
  credentials: CredentialStore;
  egress: EgressService;

  authorization: AuthorizationPortService;
  channel?: (principal: Owner) => Promise<boolean>;
  directory?: (
    scope: { tenantId: string; userId: string },
    hostname: string
  ) => Promise<{ appId: string; tenantKey: string; open(): string } | null>;
  sameOrigin(request: FastifyRequest): boolean;
  response(
    response: Response,
    signal: AbortSignal,
    budget: { remaining: number }
  ): Promise<Record<string, unknown>>;
};

type Platform = Extract<z.infer<typeof appStoreFeishuPlatformSchema>, { status: 'verified' }>;
type ApplicationRead = {
  fetch: AuthorizedFetch;
  clientId: string;
  grantedScopes: readonly string[];
  signal: AbortSignal;
};
export type CollaborationRead = 'chat' | 'message' | 'mail' | 'approval' | 'group' | 'search';
export interface CollaborationJobReads {
  readonly group: string;
  readonly operations: Readonly<Record<CollaborationRead, readonly [string, ...string[]]>>;
  readonly catalog: Readonly<Record<'approval' | 'group', readonly string[]>>;
  read(
    access: {
      service: Pick<ConnectionInvocationService, 'invoke' | 'operationOf'>;
      principal: Extract<Principal, { kind: 'local-owner' }>;
      account: { connectionId: string; subject: string };
      signal: AbortSignal;
      verify(): Promise<void>;
    },
    kind: CollaborationRead,
    args: Record<string, unknown>,
    name?: string
  ): Promise<Record<string, unknown>>;
}
export interface CollaborationBridge {
  readonly jobReads: CollaborationJobReads;
  readonly id: string;
  readonly revision: string;
  readonly catalog: readonly {
    name: string;
    id: string;
    risk: string;
    scopes: readonly (readonly string[])[];
  }[];
  calendar(store: PluginResourceServices): CalendarInstallation | undefined;
  containers(apply: Plugin.Object['apply']): PluginRegistration;
  retained(
    operation: AppStoreOperation,
    plan: AppStorePlan,
    retained: AppStorePlan | null
  ): boolean;
  scopes(input: ApplicationRead): Promise<{ scopeStatuses: Platform['scopes'] }>;
  publication(input: ApplicationRead): Promise<{
    status: number;
    sceneType: number;
    publishedVersion: Extract<Platform['publication'], { status: 'verified' }>['version'];
  }>;
  permissions(app: FastifyInstance, host: CollaborationPermissions): void;
  card(content: ChannelContent): unknown;
  parts(
    delivery: OutboundDelivery,
    receiveId: string
  ): readonly { msg_type: string; content: string }[];
  consent(name: string, request: string): ChannelContent;
  judge(
    settings: FeishuWorkSettings,
    records: FeishuWorkRecord[],
    now: Date,
    generate?: (prompt: string) => Promise<string>,
    previous?: FeishuWorkFinding[],
    separated?: Readonly<Record<string, string>>
  ): Promise<FeishuWorkFinding[]>;
}
