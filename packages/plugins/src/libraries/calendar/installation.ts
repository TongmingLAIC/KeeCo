import type {
  AppStoreOwner,
  AppStoreInstallation,
  AppStoreInstallationRevision,
  AppStorePlan,
  AppStorePreparationScope,
  AppStorePreparationTarget,
  AppStoreOperation
} from '@keeco/contracts';
export interface CalendarPreparationHost {
  owner: AppStoreOwner;
  target: AppStorePreparationTarget;
  probe(): Promise<{ incarnation: string; version: string; entryId: string }>;
  /** Original reference/identity authority; no credential payload crosses this port. */
  credential(
    owner: AppStoreOwner,
    itemId: string,
    secretRef: string,
    configurationKey?: string
  ): Promise<void | {
    providerAppId: string;
    externalAccountId: string;
    tenantKey: string;
    identityKind: 'user' | 'app';
  }>;
  /** Container preparation retains its lease guard; credential/owner guards span the atomic receipt commit. */
  prepare(
    operation: AppStoreOperation,
    scope: AppStorePreparationScope,
    commit: () => Promise<void>
  ): Promise<void>;
  cleanup(
    operation: AppStoreOperation,
    scope: AppStorePreparationScope,
    commit: () => Promise<void>
  ): Promise<void>;
}

export interface InstalledCalendar {
  inspect(
    owner: AppStoreOwner,
    installation: string,
    revision?: string
  ): Promise<{
    installation: AppStoreInstallation;
    revision: AppStoreInstallationRevision;
    plan: AppStorePlan;
    scope: AppStorePreparationScope;
  }>;
  resolve: InstalledCalendar['inspect'];
}
export interface CalendarInstallation {
  readonly active: InstalledCalendar | undefined;
  source(owner: AppStoreOwner): Promise<string | undefined>;
  attach(host: CalendarPreparationHost): InstalledCalendar;
  ensure(owner: AppStoreOwner): Promise<unknown>;
}
