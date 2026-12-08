import type { LeaseFence } from '@keeco/storage/driver';
import { newEntityId } from '@keeco/ids';
import {
  appStoreOperationSchema,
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
import { InstallationRecords, byCreation } from './installation-records.js';

/** Trusted adapter worker port. A receipt acknowledges consumption, never grants execution. */
export class InstallationPreparation {
  constructor(
    private readonly records: InstallationRecords,
    private readonly planning: InstallationPlanning,
    private readonly now: () => Date,
    private readonly fence?: LeaseFence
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
    if (Date.parse(operation.leaseUntil!) <= domainNow)
      throw new AppStoreError('app_store_operation_stale');
    if (!this.fence) throw new Error('app_store_guarded_consumer_unavailable');
    return this.fence(
      [
        {
          sql: 'SELECT id FROM plugin_resource_installations WHERE id=? AND record_json=?',
          params: [installation.id, JSON.stringify(installation)],
          expectRows: 1
        },
        // Every write of an operation keeps these columns or raises the attempt,
        // so a different action, control or plan never passes for this one.
        {
          sql: `SELECT id FROM plugin_resource_install_operations WHERE id=? AND installation_id=?
          AND owner_kind=? AND owner_id=? AND phase='preparing' AND attempt=? AND control_revision=?
          AND (plan_id=? OR (plan_id IS NULL AND CAST(? AS TEXT) IS NULL))`,
          params: [
            operation.id,
            operation.installationId,
            operation.owner.kind,
            operation.owner.id,
            operation.attempt,
            operation.controlRevision,
            operation.planId,
            operation.planId
          ],
          expectRows: 1
        },
        ...(plan ? await this.planning.guards(plan) : [])
      ],
      // The lease is read at each commit, so a same-attempt renewal stays usable
      // and an await in the consumer cannot stretch a lease that has run out.
      {
        sql: `SELECT lease_until AS deadline FROM plugin_resource_install_operations
          WHERE id=? AND phase='preparing' AND attempt=?`,
        params: [operation.id, operation.attempt],
        clockOffsetMs: domainNow - wallNow
      },
      async () => {
        const result = await task();
        if (!(await this.current(operation.id, operation.attempt, scope)))
          throw new AppStoreError('app_store_operation_stale');
        return result;
      }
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
      const rows = (
        await this.records.db.query(
          `SELECT o.record_json FROM plugin_resource_install_operations o JOIN plugin_resource_installations i ON i.id=o.installation_id
        WHERE i.operation_id=o.id AND i.control_revision=o.control_revision
        AND o.owner_kind=? AND o.owner_id=?
        AND (o.phase='pending' OR (o.phase='preparing' AND o.lease_until<=?))
        AND (CAST(? AS TEXT) IS NULL OR o.installation_id=?)`,
          [
            scope.owner.kind,
            scope.owner.id,
            timestamp,
            installationId ?? null,
            installationId ?? null
          ]
        )
      ).rows;
      const candidates = rows
        .map((row) => appStoreOperationSchema.parse(JSON.parse(String(row['record_json']))))
        .sort(byCreation);
      for (const operation of candidates) {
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
            await this.records.write([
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
        await this.records.write([
          ...(plan ? await this.planning.guards(plan) : []),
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
      await this.records.write([
        ...(plan ? await this.planning.guards(plan) : []),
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
      await this.records.write([
        ...(plan ? await this.planning.guards(plan) : []),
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
      await this.records.write([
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
