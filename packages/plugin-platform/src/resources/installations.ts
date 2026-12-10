import type {
  AppStoreInstallation,
  AppStoreInstallationRevision,
  AppStoreOperation,
  AppStoreOwner,
  AppStorePlan,
  AppStorePlanInput,
  AppStoreConfigurationGraphInput,
  AppStoreConfigurationGraph,
  AppStoreRealizationEvidence,
  AppStoreControlInput,
  AppStorePreparationTarget,
  AppStorePreparationScope
} from '@keeco/contracts';

export interface AppStoreInstallationResult {
  installation: AppStoreInstallation;
  operation: AppStoreOperation;
}

/** Called by trusted management/host services; never grants use or loads code. */
export interface AppStoreInstallations {
  /** Trusted host consumption before its preparation receipt. Protects the
   * original operation, target and graph through actual storage commits.
   * This is not an execution/resource grant. Unsupported adapters must reject. */
  withPreparationCommitGuard?<T>(
    expected: AppStoreOperation,
    scope: AppStorePreparationScope,
    task: () => Promise<T>
  ): Promise<T>;

  useCommitGuards?(
    expected: AppStoreInstallation,
    scope: AppStorePreparationScope,
    revisionId?: string
  ): Promise<import('@keeco/storage/driver').EngineStatement[]>;

  withUseCommitGuard?<T>(
    expected: AppStoreInstallation,
    scope: AppStorePreparationScope,
    task: () => Promise<T>,
    /** Verified execution or fixed selection reference; current instance controls still apply. */
    revisionId?: string
  ): Promise<T>;

  replayCommit(
    owner: AppStoreOwner,
    planId: string,
    key: string
  ): Promise<AppStoreInstallationResult | null>;
  replayControl(
    owner: AppStoreOwner,
    id: string,
    input: AppStoreControlInput
  ): Promise<AppStoreInstallationResult | null>;
  /** Read-only declarations; no plan, authorization or preparation is created. */
  configurationGraph(
    owner: AppStoreOwner,
    input: AppStoreConfigurationGraphInput,
    target: AppStorePreparationTarget
  ): Promise<AppStoreConfigurationGraph>;
  createPlan(
    owner: AppStoreOwner,
    input: AppStorePlanInput,
    target: AppStorePreparationTarget,
    excludeItemId?: string
  ): Promise<AppStorePlan>;
  getPlan(owner: AppStoreOwner, id: string): Promise<AppStorePlan | null>;
  commit(
    owner: AppStoreOwner,
    planId: string,
    idempotencyKey: string
  ): Promise<AppStoreInstallationResult>;
  get(owner: AppStoreOwner, id: string): Promise<AppStoreInstallation | null>;
  list(owner: AppStoreOwner, kind?: 'skill' | 'agent'): Promise<AppStoreInstallation[]>;
  getOperation(owner: AppStoreOwner, id: string): Promise<AppStoreOperation | null>;
  /** Every intervening control revision must have successfully re-prepared the saved graph. */
  onlyReprepared?(
    owner: AppStoreOwner,
    id: string,
    after: number,
    through: number
  ): Promise<boolean>;
  getRevision(owner: AppStoreOwner, id: string): Promise<AppStoreInstallationRevision | null>;
  control(
    owner: AppStoreOwner,
    id: string,
    input: AppStoreControlInput
  ): Promise<AppStoreInstallationResult>;
  /** Installation admission only; execution still requires current resource grants. */
  getAdmittedRevision(
    owner: AppStoreOwner,
    id: string,
    scope: AppStorePreparationScope,
    /** Verified execution or fixed selection reference. Consumers apply selection policy first. */
    revisionId?: string
  ): Promise<AppStoreInstallationRevision | null>;
  retry(owner: AppStoreOwner, operationId: string): Promise<AppStoreOperation>;
  /** Trusted host adapter only. Never expose claims/receipts as browser management commands. */
  claimPreparation(
    leaseMs: number,
    scope: AppStorePreparationScope,
    /** Restrict a composition consumer to its actual root installation. */
    installationId?: string
  ): Promise<AppStoreOperation | null>;
  renewPreparation(
    operationId: string,
    attempt: number,
    leaseMs: number,
    scope: AppStorePreparationScope
  ): Promise<boolean>;
  completePreparation(
    operationId: string,
    attempt: number,
    evidence: AppStoreRealizationEvidence,
    scope: AppStorePreparationScope
  ): Promise<boolean>;
  failPreparation(
    operationId: string,
    attempt: number,
    errorCode: string,
    scope: AppStorePreparationScope
  ): Promise<boolean>;
}
