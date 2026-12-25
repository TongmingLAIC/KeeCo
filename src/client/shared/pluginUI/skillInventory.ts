import { optionalContribution } from './discovery';
import type { QueryOpts } from '@keeco/shared/hooks/querySupport';
import type { ApiError, TenantSkillView } from '@keeco/shared/api';
import type { UseQueryResult } from '@tanstack/react-query';

export interface SkillInventory {
  useTenantSkills(
    options?: QueryOpts<TenantSkillView[]>
  ): UseQueryResult<TenantSkillView[], ApiError>;
  useSelfSkills(
    options?: QueryOpts<TenantSkillView[]>
  ): UseQueryResult<TenantSkillView[], ApiError>;
}

export const skillInventory = optionalContribution<SkillInventory>(
  'skill.inventory',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/skill.inventory.ts',
    { eager: true, import: 'default' }
  )
);
