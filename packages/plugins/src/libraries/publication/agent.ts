import {
  type AppStoreOwner,
  type AppStoreItem,
  type AppStoreVersion,
  type Principal
} from '@keeco/contracts';
import {
  type AgentPlatformStore,
  type AgentRecord,
  type AgentCreationEvidence,
  type AgentReleaseRecord
} from '@keeco/agent-platform';
export interface AgentPublicationAuthority {
  /** Current domain authoring rights, independently of original creator evidence. */
  authorize(principal: Principal, agent: AgentRecord): Promise<boolean>;
  /** Resolve resource ownership from the original scope and actual identity directory. */
  owner(creation: AgentCreationEvidence, agent: AgentRecord): Promise<AppStoreOwner | null>;
}
export interface AgentPublicationSource {
  authorizeResource(
    principal: Principal,
    tenantId: string,
    agentId: string,
    owner: AppStoreOwner
  ): Promise<void>;
  publish(input: {
    principal: Principal;
    owner: AppStoreOwner;
    release: AgentReleaseRecord;
    visibility: 'owner' | 'public';
    dependencyBindings?: readonly { dependencyId: string; itemId: string; versionId: string }[];
  }): Promise<{
    item: AppStoreItem;
    version: AppStoreVersion;
  }>;
}

import type { AppStorePreparationTarget } from '@keeco/contracts';
export interface NativeAgentHost {
  readonly owner: AppStoreOwner;
  readonly target: AppStorePreparationTarget;
  readonly tenantId: string;
  authorize(principal: ExecutionPrincipal): Promise<boolean>;
  /** Root verifies its actual Agent executor, Skill consumer and current Cordis lifetime. */
  probe(): Promise<{ service: SkillConsumer; incarnation: string }>;
  /** Root retains the real host lifecycle through reads and final database commits. */
  withRuntime<T>(
    lifecycle: { readonly active: boolean; onDispose(callback: () => void): () => void },
    task: () => Promise<T>
  ): Promise<T>;
}
import type {
  AgentPinAuthority,
  ExecutionPrincipal,
  InstalledReleaseView
} from '@keeco/agent-runtime';
import type { AgentLifecycleService } from '@keeco/agent-platform';
export type InstalledAgentRuntimeResolution = Awaited<
  ReturnType<AgentLifecycleService['resolveReleaseConfig']>
> & {
  installation: InstalledReleaseView['installation'];
  configurationActor: string;
  storeInstallation: NonNullable<InstalledReleaseView['storeInstallation']>;
  installedSkills: NonNullable<InstalledReleaseView['installedSkills']>;
};
export interface InstalledAgentRuntime {
  resolve(
    input: Parameters<AgentPinAuthority['resolveInstalledRelease']>[0]
  ): Promise<InstalledAgentRuntimeResolution | null>;
  withBindingCommitGuard: NonNullable<AgentPinAuthority['withBindingCommitGuard']>;
}

export interface SkillConsumer {
  withReadCommitGuard<T>(tenantId: string, task: () => Promise<T>): Promise<T>;
}

type VerifyDependency = (
  owner: AppStoreOwner,
  pin: { tenantId: string; revisionId: string; revisionDigest: string },
  reference: { itemId: string; versionId: string }
) => Promise<void>;
export interface SkillVerification {
  verifyDependency: VerifyDependency;
  verifyInstalledDependency?: VerifyDependency;
}

interface AgentInstallationHost extends InstalledAgentRuntime {
  tick(): Promise<void>;
  consumeInstallation<T>(
    principal: ExecutionPrincipal,
    id: string,
    consume: () => Promise<T>,
    revisionId?: string
  ): Promise<T>;
}

import type { AppStoreCatalog } from '@keeco/plugin-platform/resources';
import type {} from '../../composition/slots/resource.provider.js';
export interface AgentPublicationPort {
  readonly AgentPublicationSource: new (
    catalog: AppStoreCatalog,
    store: AgentPlatformStore,
    authority: AgentPublicationAuthority,
    skills?: SkillVerification | undefined,
    options?: {
      allowGraphPublication?: boolean;
      allowLocalModelDependencies?: boolean;
    }
  ) => AgentPublicationSource;
  attachAgentSource(source: AgentPublicationSource): void;
  attachAgentHost(host: NativeAgentHost): AgentInstallationHost;
  readonly agentHost: AgentInstallationHost | undefined;
}
declare module '../../composition/slots/resource.provider.js' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Optional services consumed through this port.
  interface ResourceExtensions extends AgentPublicationPort {}
}
