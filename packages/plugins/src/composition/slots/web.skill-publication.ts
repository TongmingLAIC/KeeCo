import type { Principal, AppStoreOwner, OwnerScopeRef } from '@keeco/contracts';
import type { AppStoreCatalog } from '@keeco/plugin-platform/resources';

export interface WebSkillAuthority {
  authorize(principal: Principal, skill: { tenantId: string }): Promise<boolean>;
  owner(
    creation: { creator: { kind: 'account' | 'local-owner'; id: string }; scope: OwnerScopeRef },
    skill: { tenantId: string; createdBy: string }
  ): Promise<AppStoreOwner | null>;
}
export type WebSkillPublication<Skills, Publications, Source> = (
  catalog: AppStoreCatalog,
  skills: Skills,
  publications: Publications,
  authority: WebSkillAuthority
) => Source;
