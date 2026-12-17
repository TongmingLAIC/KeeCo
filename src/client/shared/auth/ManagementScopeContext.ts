import { createContext, type RefObject } from 'react';
import type { ManagementScope } from './useManagementScopes';
import type { ManagementDraftActions } from './managementDrafts';

/** Set only after the management credential has been verified. */
export const ManagementScopeContext = createContext<{
  tenantId: string;
  clientModule?: ManagementScope['clientModule'];
  reload?: () => void;
  kind?: ManagementScope['kind'];
  hasPlatform?: boolean;
  hasEnterprise?: boolean;
} | null>(null);

export const ManagementToolbarContext = createContext<{
  name: string;
  busy: boolean;
  tenantId?: string;
  draftGuard?: RefObject<ManagementDraftActions | null>;
  chooseScope: () => void;
  chooseEnterprise?: (next: ManagementScope) => void;
} | null>(null);
