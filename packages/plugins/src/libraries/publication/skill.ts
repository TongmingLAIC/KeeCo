import {
  type Principal,
  type AppStoreOwner,
  type AppStoreItem,
  type AppStoreVersion
} from '@keeco/contracts';
import {
  type SkillService,
  type SkillPublicationService,
  type SkillCreationEvidence,
  type SkillRecord
} from '@keeco/skills';
import type { BoundSkill, ExecutionPrincipal } from '@keeco/agent-runtime';
export interface SkillPublicationAuthority {
  authorize(principal: Principal, skill: SkillRecord): Promise<boolean>;
  owner(creation: SkillCreationEvidence, skill: SkillRecord): Promise<AppStoreOwner | null>;
}
export interface SkillPublicationSource {
  authorizeResource(
    principal: Principal,
    tenantId: string,
    skillId: string,
    owner: AppStoreOwner
  ): Promise<void>;
  publish(input: {
    principal: Principal;
    owner: AppStoreOwner;
    tenantId: string;
    revisionId: string;
    idempotencyKey: string;
    visibility: 'owner' | 'public';
    composition?: { contains: { itemId: string; versionId: string; key: string }[] };
  }): Promise<{
    item: AppStoreItem;
    version: AppStoreVersion;
  }>;
}
export interface SkillInstallationHost {
  tick(): Promise<void>;
  dispose(): Promise<void>;
  resolveSelection(
    owner: AppStoreOwner,
    id: string
  ): Promise<{
    skillId: string;
    revisionId: string;
    storeInstallationId: string;
    storeInstallationRevisionId?: string;
  }>;

  resolveInstallation(
    principal: ExecutionPrincipal,
    id: string,
    skillId?: string,
    installationRevisionId?: string
  ): Promise<BoundSkill>;
  assertInstallation(principal: ExecutionPrincipal, pin: BoundSkill): Promise<void>;
}

import type { AppStorePreparationTarget } from '@keeco/contracts';
export interface NativeSkillHost {
  readonly externalSource?: ExternalSkillPublicationSource;
  readonly owner: AppStoreOwner;
  readonly target: AppStorePreparationTarget;
  readonly tenantId: string;
  /** Trusted root checks current local-owner identity and proof, including delegated access. */
  authorize(principal: ExecutionPrincipal): Promise<boolean>;
  /** Current root lifetime and actual consumer identity, never a catalog-only ready flag. */
  probe(): Promise<{ service: SkillService; incarnation: string }>;
}

import type { ExternalPublicationService } from '@keeco/plugin-platform/resources';
import type { SkillExternalPackageAccess } from '@keeco/skills';
import type { SkillVerification } from './agent.js';
interface ExternalSkillPublicationSource {
  inspectPublished(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    service: SkillService
  ): Promise<void>;
}

import type { AppStoreCatalog } from '@keeco/plugin-platform/resources';
import type {} from '../../composition/slots/resource.provider.js';
export interface SkillPublicationPort {
  readonly SkillPublicationSource: new (
    catalog: AppStoreCatalog,
    skills: SkillService,
    pins: SkillPublicationService,
    authority: SkillPublicationAuthority
  ) => SkillPublicationSource;
  attachSkillSource(source: SkillPublicationSource): void;
  attachSkillHost(host: NativeSkillHost): SkillInstallationHost;
  readonly skillHost: SkillInstallationHost | undefined;

  verifySkillDependency: SkillVerification['verifyDependency'];
  verifyInstalledSkillDependency: SkillVerification['verifyDependency'];
  readonly ExternalSkillPublicationSource: new (
    catalog: AppStoreCatalog,
    publications: ExternalPublicationService['source'],
    service: SkillService,
    principal: () => Promise<Principal | null>
  ) => ExternalSkillPublicationSource;
  externalSkillPackageAccess(
    catalog: AppStoreCatalog,
    publications: ExternalPublicationService['source'],
    current: () => Promise<{
      owner: AppStoreOwner;
      scope: { tenantId: string; userId: string };
    } | null>
  ): SkillExternalPackageAccess;
}
declare module '../../composition/slots/resource.provider.js' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Optional services consumed through this port.
  interface ResourceExtensions extends SkillPublicationPort {}
}
