import { pgExecutor, pgCoordinatedTransaction } from '@keeco/storage';
import { writeAppStoreStatements } from './pg-statements.js';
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
import { PgInstallationPlanning } from './pg-installation-planning.js';
import { PgInstallationRecords } from './pg-installation-records.js';

/** Trusted adapter worker port. A receipt acknowledges consumption, never grants execution. */
export class PgInstallationPreparation {
  constructor(
    private readonly records: PgInstallationRecords,
    private readonly planning: PgInstallationPlanning,
    private readonly now: () => Date
  ) {}

  async claim(
    leaseMs: number,
    inputScope: AppStorePreparationScope,
    installationId?: string
  ): Promise<AppStoreOperation | null> {
    this.lease(leaseMs);
    const scope = preparationScope(inputScope);
    return pgCoordinatedTransaction(this.records.pool, 'app-store:catalog', async () => {
      const timestamp = this.now().toISOString();
      const params = [
        timestamp,
        scope.owner.kind,
        scope.owner.id,
        scope.target.kind,
        scope.target.host,
        scope.target.hostId
      ];
      if (installationId !== undefined) params.push(installationId);
      const rows = (
        await pgExecutor(this.records.pool).query(
          `SELECT o.id FROM plugin_resource_install_operations o JOIN plugin_resource_installations i ON i.id=o.installation_id
        WHERE i.operation_id=o.id AND i.control_revision=o.control_revision
        AND o.owner_kind=$2 AND o.owner_id=$3
        AND o.record_json::jsonb->'target'->>'kind'=$4
        AND o.record_json::jsonb->'target'->>'host'=$5
        AND o.record_json::jsonb->'target'->>'hostId'=$6
        AND (o.phase='pending' OR (o.phase='preparing' AND o.lease_until<=$1))
        ${installationId === undefined ? '' : 'AND o.installation_id=$7'}
        ORDER BY o.id`,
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
            await writeAppStoreStatements(this.records.pool, [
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
        await writeAppStoreStatements(this.records.pool, [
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
    return pgCoordinatedTransaction(this.records.pool, 'app-store:catalog', async () => {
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
      await writeAppStoreStatements(this.records.pool, [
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
    return pgCoordinatedTransaction(this.records.pool, 'app-store:catalog', async () => {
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
      await writeAppStoreStatements(this.records.pool, [
        ...(plan ? this.planning.guards(plan) : []),
        this.records.currentGuard(operation),
        this.records.leaseGuard(operation, timestamp),
        ...(revision
          ? [
              {
                sql: 'INSERT INTO plugin_resource_install_revisions(id,installation_id,plan_id,record_json) VALUES($1,$2,$3,$4)',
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
          sql: 'INSERT INTO plugin_resource_install_receipts(operation_id,attempt,evidence_json,created_at) VALUES($1,$2,$3,$4)',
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
    return pgCoordinatedTransaction(this.records.pool, 'app-store:catalog', async () => {
      const operation = await this.current(id, attempt, scope);
      if (!operation) return false;
      const installation = await this.records.requireInstallation(
        operation.owner,
        operation.installationId
      );
      const timestamp = this.now().toISOString();
      if (operation.leaseUntil! <= timestamp) return false;
      await writeAppStoreStatements(this.records.pool, [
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
