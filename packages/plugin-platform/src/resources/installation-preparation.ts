import { guardedAppStoreDatabase } from './portable-database.js';
import { newEntityId } from '@keeco/ids';
import {
  type AppStoreOperation,
  type AppStoreRealizationEvidence,
  type AppStoreInstallationRevision,
  type AppStorePreparationScope
} from '@keeco/contracts';
import { AppStoreError } from './catalog.js';
import {
  preparationScope,
  preparationReceipt,
  scopeCovers,
  sameTarget
} from './preparation-binding.js';
import { InstallationPlanning, digest } from './installation-planning.js';
import { InstallationRecords } from './installation-records.js';

/** Trusted adapter worker port. A receipt acknowledges consumption, never grants execution. */
export class InstallationPreparation {
  constructor(
    private readonly records: InstallationRecords,
    private readonly planning: InstallationPlanning,
    private readonly now: () => Date
  ) {}

  async consume<T>(
    expected: AppStoreOperation,
    inputScope: AppStorePreparationScope,
    task: () => Promise<T>
  ): Promise<T> {
    const snapshot = structuredClone(expected);
    const scope = preparationScope(inputScope);
    const operation = await this.current(snapshot.id, snapshot.attempt, scope);
    // Renewal changes lease/updatedAt only; a different action, control or plan
    // can never inherit this consumer's authority.
    const identity = (value: AppStoreOperation) =>
      digest({ ...value, leaseUntil: null, updatedAt: '' });
    if (!operation || identity(operation) !== identity(snapshot))
      throw new AppStoreError('app_store_operation_stale');
    const installation = await this.records.requireInstallation(
      operation.owner,
      operation.installationId
    );
    const plan = operation.planId
      ? await this.records.requirePlan(operation.owner, operation.planId)
      : null;
    if (plan) await this.planning.revalidate(plan);
    const wallNow = Date.now(),
      domainNow = this.now().getTime();
    const remaining = Date.parse(operation.leaseUntil!) - domainNow;
    if (remaining <= 0) throw new AppStoreError('app_store_operation_stale');
    // The worker checks time again immediately before COMMIT. An await in the
    // consumer cannot turn a captured timestamp into an unbounded lease. Read
    // the original current lease so a valid same-attempt renewal remains usable.
    // The offset preserves the store's injected clock for isolated protocol tests.
    const clockOffset = domainNow - wallNow;
    const guarded = guardedAppStoreDatabase(this.records.db);
    return guarded.withLifecycleCommitGuard({ active: true, onDispose: () => () => {} }, () =>
      guarded.withReadConsumerGuard(() =>
        guarded.withCommitGuard(
          [
            {
              sql: 'SELECT id FROM plugin_resource_installations WHERE id=? AND record_json=?',
              params: [installation.id, JSON.stringify(installation)],
              expectRows: 1,
              repeatableRead: true
            },
            {
              sql: `SELECT id FROM plugin_resource_install_operations WHERE id=? AND phase='preparing' AND attempt=?
          AND json_remove(record_json,'$.leaseUntil','$.updatedAt')=json_remove(?,'$.leaseUntil','$.updatedAt')`,
              params: [operation.id, operation.attempt, JSON.stringify(operation)],
              expectRows: 1,
              repeatableRead: true
            },
            {
              sql: `SELECT id FROM plugin_resource_install_operations WHERE id=? AND phase='preparing' AND attempt=?
                  AND julianday(lease_until) > julianday('now') + (? / 86400000.0)`,
              params: [operation.id, operation.attempt, clockOffset],
              expectRows: 1,
              beforeCommit: true
            },
            ...(plan ? this.planning.guards(plan) : [])
          ],
          async () => {
            const result = await task();
            if (!(await this.current(operation.id, operation.attempt, scope)))
              throw new AppStoreError('app_store_operation_stale');
            return result;
          }
        )
      )
    );
  }

  async claim(
    leaseMs: number,
    inputScope: AppStorePreparationScope,
    installationId?: string
  ): Promise<AppStoreOperation | null> {
    this.lease(leaseMs);
    const scope = preparationScope(inputScope);
    return this.records.db.coordinate('app-store:catalog', async () => {
      const timestamp = this.now().toISOString();
      const params = [
        scope.owner.kind,
        scope.owner.id,
        scope.target.kind,
        scope.target.host,
        scope.target.hostId,
        timestamp
      ];
      if (installationId !== undefined) params.push(installationId);
      const rows = (
        await this.records.db.query(
          `SELECT o.id FROM plugin_resource_install_operations o JOIN plugin_resource_installations i ON i.id=o.installation_id
        WHERE i.operation_id=o.id AND i.control_revision=o.control_revision
        AND o.owner_kind=? AND o.owner_id=?
        AND json_extract(o.record_json,'$.target.kind')=?
        AND json_extract(o.record_json,'$.target.host')=?
        AND json_extract(o.record_json,'$.target.hostId')=?
        AND (o.phase='pending' OR (o.phase='preparing' AND o.lease_until<=?))
        ${installationId === undefined ? '' : 'AND o.installation_id=?'}
        ORDER BY o.rowid`,
          params
        )
      ).rows;
      for (const row of rows) {
        const operation = (await this.records.rawOperation(String(row['id'])))!;
        if (!scopeCovers(scope, operation.owner, operation.target, operation.preparationBindings))
          continue;
        const installation = await this.records.requireInstallation(
          operation.owner,
          operation.installationId
        );
        if (!sameTarget(installation.target, operation.target)) continue;
        const plan = operation.planId
          ? await this.records.requirePlan(operation.owner, operation.planId)
          : null;
        // A revoked candidate must not monopolize the queue. Record failure and continue cleanup/other work.
        if (plan) {
          try {
            await this.planning.revalidate(plan);
          } catch (error) {
            if (!(error instanceof AppStoreError)) throw error;
            const failed = {
              ...operation,
              phase: 'failed' as const,
              leaseUntil: null,
              errorCode: error.code,
              updatedAt: timestamp
            };
            await this.records.db.transaction([
              this.records.currentGuard(operation),
              this.records.operationWrite(failed, operation),
              this.records.installationWrite(
                { ...installation, realizationState: 'failed', updatedAt: timestamp },
                installation
              )
            ]);
            continue;
          }
        }
        const next: AppStoreOperation = {
          ...operation,
          phase: 'preparing',
          attempt: operation.attempt + 1,
          leaseUntil: new Date(this.now().getTime() + leaseMs).toISOString(),
          errorCode: null,
          updatedAt: timestamp
        };
        await this.records.db.transaction([
          ...(plan ? this.planning.guards(plan) : []),
          this.records.currentGuard(operation),
          this.records.operationWrite(next, operation)
        ]);
        return next;
      }
      return null;
    });
  }

  async renew(
    id: string,
    attempt: number,
    leaseMs: number,
    inputScope: AppStorePreparationScope
  ): Promise<boolean> {
    this.lease(leaseMs);
    const scope = preparationScope(inputScope);
    return this.records.db.coordinate('app-store:catalog', async () => {
      const operation = await this.current(id, attempt, scope);
      if (!operation) return false;
      const plan = operation.planId
        ? await this.records.requirePlan(operation.owner, operation.planId)
        : null;
      if (plan) await this.planning.revalidate(plan);
      const timestamp = this.now().toISOString();
      if (operation.leaseUntil! <= timestamp) return false;
      const next = {
        ...operation,
        leaseUntil: new Date(Date.parse(timestamp) + leaseMs).toISOString(),
        updatedAt: timestamp
      };
      await this.records.db.transaction([
        ...(plan ? this.planning.guards(plan) : []),
        this.records.currentGuard(operation),
        this.records.leaseGuard(operation, timestamp),
        this.records.operationWrite(next, operation)
      ]);
      return true;
    });
  }

  async complete(
    id: string,
    attempt: number,
    evidence: AppStoreRealizationEvidence,
    inputScope: AppStorePreparationScope
  ): Promise<boolean> {
    const scope = preparationScope(inputScope);
    return this.records.db.coordinate('app-store:catalog', async () => {
      const operation = await this.current(id, attempt, scope);
      if (!operation) return false;
      const installation = await this.records.requireInstallation(
        operation.owner,
        operation.installationId
      );
      const plan = operation.planId
        ? await this.records.requirePlan(operation.owner, operation.planId)
        : null;
      const receipt = preparationReceipt(
        operation,
        evidence,
        plan,
        plan ? [] : await this.records.outstandingBindings(installation)
      );
      if (plan) await this.planning.revalidate(plan);
      const timestamp = this.now().toISOString();
      if (operation.leaseUntil! <= timestamp) return false;
      const revision: AppStoreInstallationRevision | null = plan
        ? {
            id: newEntityId(),
            installationId: installation.id,
            planId: plan.id,
            evidence: receipt,
            createdAt: timestamp
          }
        : null;
      const next = {
        ...installation,
        realizationState:
          operation.action === 'disable'
            ? ('disabled' as const)
            : operation.action === 'uninstall'
              ? ('uninstalled' as const)
              : ('ready' as const),
        desiredState:
          operation.action === 'uninstall' ? ('uninstalled' as const) : installation.desiredState,
        effectiveRevisionId:
          operation.action === 'uninstall'
            ? null
            : (revision?.id ?? installation.effectiveRevisionId),
        admissionOpen: plan !== null,
        updatedAt: timestamp
      };
      const done = {
        ...operation,
        phase: 'succeeded' as const,
        leaseUntil: null,
        errorCode: null,
        updatedAt: timestamp
      };
      await this.records.db.transaction([
        ...(plan ? this.planning.guards(plan) : []),
        this.records.currentGuard(operation),
        this.records.leaseGuard(operation, timestamp),
        ...(revision
          ? [
              {
                sql: 'INSERT INTO plugin_resource_install_revisions(id,installation_id,plan_id,record_json) VALUES(?,?,?,?)',
                params: [
                  revision.id,
                  revision.installationId,
                  revision.planId,
                  JSON.stringify(revision)
                ],
                expectRows: 1
              }
            ]
          : []),
        this.records.operationWrite(done, operation),
        this.records.installationWrite(next, installation),
        // Receipts for cleanup also remain durable without manufacturing an active revision.
        {
          sql: 'INSERT INTO plugin_resource_install_receipts(operation_id,attempt,evidence_json,created_at) VALUES(?,?,?,?)',
          params: [operation.id, attempt, JSON.stringify(receipt), timestamp],
          expectRows: 1
        }
      ]);
      return true;
    });
  }

  async fail(
    id: string,
    attempt: number,
    errorCode: string,
    inputScope: AppStorePreparationScope
  ): Promise<boolean> {
    const scope = preparationScope(inputScope);
    if (!errorCode.trim() || errorCode.length > 160) throw new AppStoreError('app_store_invalid');
    return this.records.db.coordinate('app-store:catalog', async () => {
      const operation = await this.current(id, attempt, scope);
      if (!operation) return false;
      const installation = await this.records.requireInstallation(
        operation.owner,
        operation.installationId
      );
      const timestamp = this.now().toISOString();
      if (operation.leaseUntil! <= timestamp) return false;
      await this.records.db.transaction([
        this.records.currentGuard(operation),
        this.records.leaseGuard(operation, timestamp),
        this.records.operationWrite(
          { ...operation, phase: 'failed', leaseUntil: null, errorCode, updatedAt: timestamp },
          operation
        ),
        this.records.installationWrite(
          { ...installation, realizationState: 'failed', updatedAt: timestamp },
          installation
        )
      ]);
      return true;
    });
  }

  private async current(
    id: string,
    attempt: number,
    scope: AppStorePreparationScope
  ): Promise<AppStoreOperation | null> {
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw new AppStoreError('app_store_invalid');
    const operation = await this.records.rawOperation(id);
    if (
      !operation ||
      !scopeCovers(scope, operation.owner, operation.target, operation.preparationBindings) ||
      operation.phase !== 'preparing' ||
      operation.attempt !== attempt ||
      operation.leaseUntil === null ||
      Date.parse(operation.leaseUntil) <= this.now().getTime()
    )
      return null;
    const installation = await this.records.requireInstallation(
      operation.owner,
      operation.installationId
    );
    return sameTarget(installation.target, operation.target) &&
      installation.controlRevision === operation.controlRevision &&
      installation.operationId === operation.id
      ? operation
      : null;
  }
  private lease(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 1000 || ms > 300000)
      throw new AppStoreError('app_store_invalid');
  }
}
