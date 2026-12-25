import type { BoundSkill, ExecutionPrincipal } from '@keeco/agent-runtime';
import type { AppStoreOwner, AppStorePreparationTarget } from '@keeco/contracts';
import type {
  AppStoreCatalog,
  AppStoreInstallations,
  AppStoreManagementAdapters,
  AppStoreSourceRecord
} from '@keeco/plugin-platform/resources';

export interface InstallationScope {
  catalog: AppStoreCatalog;
  installations: AppStoreInstallations;
  disposed(): boolean;
}

type Host = NonNullable<AppStoreManagementAdapters['host']>;
export interface SessionConsumer {
  resolveSelection: NonNullable<Host['sessionSelection']>;
  resolveSkillInstallation(
    principal: ExecutionPrincipal,
    id: string,
    skillId?: string,
    installationRevisionId?: string
  ): Promise<BoundSkill>;
  assertSkillInstallation(principal: ExecutionPrincipal, pin: BoundSkill): Promise<void>;
}

export interface InstallationProvider {
  matches(source: AppStoreSourceRecord): boolean;
  readonly component?: readonly [string, { brandKey?: string }];
  readonly consumer?: SessionConsumer | undefined;
  readonly current:
    | {
        readonly host: { owner: AppStoreOwner; target: AppStorePreparationTarget };
        wake(): void;
        dispose(): Promise<void>;
        inspectActions?: NonNullable<Host['inspectActions']>;
        requireSupported(
          ...args: Parameters<NonNullable<Host['requireSupported']>>
        ): Promise<unknown>;
      }
    | undefined;
  validatePlan?: NonNullable<Host['validatePlan']>;
}
