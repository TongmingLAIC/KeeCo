import { TaskDelegationManagement } from './task-delegation-management.js';
import type { ToolPermissionDecision } from './capability-permissions-core.js';
import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import {
  taskGrantCapability,
  taskPermissionKey,
  SYSTEM_PERMISSION_KEY
} from './capability-permissions-core.js';
import { OfficeTaskPermissionEvidence, officeTaskResourceKey } from './office-task-permission.js';
import { readSessionTaskLineage, type TaskEvidenceQuery } from './session-task-lineage.js';
import { newEntityId } from '@keeco/ids';
import { permissionDigest, permissionSource } from '@keeco/plugin-permissions';
import type { IdentityAuthentication } from '@keeco/identity';
import { toolUserArguments, type RunRecord, type RunStore } from '@keeco/agent-runtime/portable';
import type {
  SqliteDriverPort,
  SqliteDriverStatement as SqliteStatement
} from '@keeco/storage/driver';
type PermissionRuns = Pick<RunStore, 'getRun' | 'listCalls' | 'revalidateSessionRun'> &
  Partial<
    Pick<import('@keeco/agent-runtime/portable').SqliteRunStore, 'decideApprovalWithAuthorization'>
  >;
type ExecutorSource = (tenants: string[]) => Promise<{ key: string; name: string }[]>;
type RememberInput = Parameters<NonNullable<CapabilityPermissionStorage['remember']>>[0];
type SqliteDatabase = Pick<SqliteDriverPort, 'query' | 'transaction' | 'coordinate' | 'migrate'> &
  Partial<Pick<import('@keeco/storage').SqliteDatabase, 'withCommitGuard'>>;
import type {
  CapabilityPermissionStorage,
  CapabilityAuthorizationScope,
  CapabilityAuthorizationRecord,
  CapabilitySettingMode
} from './capability-permissions-core.js';

/** Human application policy needs the original device owner and settings, independently of Run execution. */
export class SqliteOwnerApplicationSettings {
  constructor(protected readonly db: SqliteDatabase) {}

  async withApplicationPolicy<T>(
    source: IdentityAuthentication,
    binding: { ownerId: string; itemId: string },
    _capability: string,
    task: () => Promise<T>
  ): Promise<T> {
    const { ownerId } = await this.identity(source);
    if (ownerId !== binding.ownerId) throw new Error('application_policy_owner_changed');
    if (!this.db.withCommitGuard) throw new Error('application_policy_guard_unavailable');
    const ownerGuard = {
      sql: `SELECT 1 FROM host_owners h JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id
        JOIN identity_tenants t ON t.id=h.tenant_id WHERE h.owner_id=? AND u.id=? AND u.status='active' AND t.status='active'`,
      params: [ownerId, String(source)],
      repeatableRead: true as const,
      expectRows: 1
    };
    // The immutable permission migration includes foreign keys to agent_runs.
    // A host without that domain can read unset policy without creating a ledger.
    return this.db.withCommitGuard([ownerGuard], task);
  }
  async identity(source: IdentityAuthentication) {
    // Account-session proofs cannot authenticate a device owner.
    if (typeof source !== 'string') throw new Error('local_owner_authentication_required');
    const row = (
      await this.db.query(
        `SELECT h.owner_id,u.id,u.tenant_id,u.display_name AS name
      FROM host_owners h JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
      JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
      WHERE u.id=?`,
        [source]
      )
    ).rows[0];
    if (!row) throw new Error('local_owner_authentication_required');
    return {
      ownerId: String(row.owner_id),
      contexts: [
        {
          id: String(row.id),
          tenantId: String(row.tenant_id),
          name: String(row.name),
          kind: 'personal' as const,
          state: 'active' as const,
          requiresEnterpriseAuthentication: false
        }
      ]
    };
  }
  async settings(ownerId: string, ids: string[], executorKey = 'builtin:assistant') {
    if (!ids.length) return [];
    const rows = (
      await this.db.query(
        `SELECT * FROM account_capability_settings WHERE owner_id=? AND executor_key=? AND capability IN (${ids.map(() => '?').join(',')})`,
        [ownerId, executorKey, ...ids]
      )
    ).rows;
    return rows.map((r) => ({
      capability: String(r.capability),
      migrated_from: r.migrated_from === null ? null : String(r.migrated_from),
      enabled: r.enabled === 1,
      mode: r.mode as CapabilitySettingMode | null,
      revision: Number(r.revision),
      authorization_scope: r.authorization_scope
        ? (JSON.parse(String(r.authorization_scope)) as CapabilityAuthorizationScope)
        : null
    }));
  }
}

/** Storage only. Grant semantics and runtime checks remain in CapabilityPermissions. */
export class SqliteCapabilityPermissionStorage
  extends SqliteOwnerApplicationSettings
  implements CapabilityPermissionStorage
{
  private readonly queryTaskEvidence: TaskEvidenceQuery = (sql, values) => {
    const params: unknown[] = [];
    const query = sql.replace(/\$(\d+)/g, (_, index: string) => {
      params.push(values[Number(index) - 1]);
      return '?';
    });
    return this.db.query(query, params as Parameters<SqliteDatabase['query']>[1]);
  };
  sessionTaskLineage(run: RunRecord) {
    return readSessionTaskLineage(run, this.runs, this.queryTaskEvidence, true);
  }
  get taskDelegations() {
    return new TaskDelegationManagement(this.queryTaskEvidence, true);
  }
  get officeTasks() {
    return new OfficeTaskPermissionEvidence(this.queryTaskEvidence, this.runs, true);
  }
  private constructor(
    db: SqliteDatabase,
    private readonly runs: PermissionRuns,
    private readonly installedExecutors?: ExecutorSource,
    readonly sessionFolder?: CapabilityPermissionStorage['sessionFolder']
  ) {
    super(db);
  }
  /** Finish a historical policy migration only when its original Run-schema parent exists. */
  static async openOwnerSettings(db: SqliteDatabase): Promise<SqliteOwnerApplicationSettings> {
    const { rows } = await db.query(`SELECT 1 WHERE
      EXISTS(SELECT 1 FROM sqlite_master WHERE name='agent_runs' AND type='table')
      AND EXISTS(SELECT 1 FROM keeco_schema_versions WHERE domain='capability-permissions')
      AND NOT EXISTS(SELECT 1 FROM host_owner_migration_receipts WHERE domain='capability_permissions')`);
    if (rows.length) await this.prepareSchema(db);
    return new SqliteOwnerApplicationSettings(db);
  }

  static async open(
    db: SqliteDatabase,
    runs: PermissionRuns,
    installedExecutors?: ExecutorSource,
    sessionFolder?: CapabilityPermissionStorage['sessionFolder']
  ) {
    await this.prepareSchema(db);
    return new SqliteCapabilityPermissionStorage(db, runs, installedExecutors, sessionFolder);
  }

  private static async prepareSchema(db: SqliteDatabase) {
    const version = Number(
      (
        await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'capability-permissions'
        ])
      ).rows[0]?.version ?? 0
    );
    if (version <= 1)
      await db.migrate('capability-permissions', 1, [
        {
          script: true,
          sql: `
      CREATE TABLE account_capability_settings (
        account_id TEXT NOT NULL REFERENCES identity_accounts(id), capability TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision INTEGER NOT NULL,
        authorization_scope TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY(account_id,capability));
      CREATE TABLE account_capability_setting_events (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, capability TEXT NOT NULL,
        enabled INTEGER NOT NULL, revision INTEGER NOT NULL, authorization_scope TEXT,
        created_at TEXT NOT NULL);
    `
        }
      ]);
    if (version <= 2)
      await db.migrate('capability-permissions', 2, [
        {
          script: true,
          sql: `
      ALTER TABLE account_capability_settings ADD COLUMN mode TEXT CHECK(mode IN ('ask','allow','deny'));
      ALTER TABLE account_capability_setting_events ADD COLUMN mode TEXT CHECK(mode IN ('ask','allow','deny'));
      UPDATE account_capability_settings SET mode=CASE WHEN enabled=1 THEN 'allow' ELSE 'deny' END;
      UPDATE account_capability_setting_events SET mode=CASE WHEN enabled=1 THEN 'allow' ELSE 'deny' END;
    `
        }
      ]);
    if (version <= 3)
      await db.migrate('capability-permissions', 3, [
        {
          script: true,
          sql: `
      ALTER TABLE account_capability_settings RENAME TO legacy_account_capability_settings;
      CREATE TABLE account_capability_settings (
        account_id TEXT NOT NULL REFERENCES identity_accounts(id), executor_key TEXT NOT NULL,
        capability TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        revision INTEGER NOT NULL, authorization_scope TEXT,
        mode TEXT NOT NULL CHECK(mode IN ('unset','allow','deny')), migrated_from TEXT,
        updated_at TEXT NOT NULL, PRIMARY KEY(account_id,executor_key,capability));
      INSERT INTO account_capability_settings
        SELECT account_id,'builtin:assistant',capability,CASE WHEN mode='ask' THEN 0 ELSE enabled END,revision,authorization_scope,
          CASE WHEN mode='ask' THEN 'unset' ELSE COALESCE(mode,CASE WHEN enabled=1 THEN 'allow' ELSE 'deny' END) END,
          'account:agents',updated_at FROM legacy_account_capability_settings;
      ALTER TABLE account_capability_setting_events RENAME TO legacy_account_capability_setting_events;
      CREATE TABLE account_capability_setting_events (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, capability TEXT NOT NULL,
        enabled INTEGER NOT NULL, revision INTEGER NOT NULL, authorization_scope TEXT,
        created_at TEXT NOT NULL, mode TEXT CHECK(mode IN ('ask','unset','allow','deny')),
        executor_key TEXT NOT NULL);
      INSERT INTO account_capability_setting_events SELECT *, 'account:agents' FROM legacy_account_capability_setting_events;
      CREATE TABLE capability_task_delegations (
        id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES agent_runs(id),executor_key TEXT NOT NULL,
        capability TEXT NOT NULL,scope TEXT NOT NULL,settings_revision INTEGER NOT NULL,
        policy_revision INTEGER NOT NULL,source_call_id TEXT NOT NULL,created_at TEXT NOT NULL,
        UNIQUE(run_id,executor_key,capability));
    `
        }
      ]);
    if (version <= 4)
      await db.migrate('capability-permissions', 4, [
        {
          script: true,
          sql: `
      CREATE TABLE capability_run_refusals (
        id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES agent_runs(id),executor_key TEXT NOT NULL,
        capability TEXT NOT NULL,settings_revision INTEGER NOT NULL,policy_revision INTEGER NOT NULL,
        source_call_id TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(run_id,executor_key,capability));
    `
        }
      ]);
    if (version <= 5)
      await db.migrate('capability-permissions', 5, [
        {
          script: true,
          sql: `
      CREATE TABLE capability_authorization_records (
        id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES identity_accounts(id),run_id TEXT NOT NULL REFERENCES agent_runs(id),
        call_id TEXT NOT NULL,capability TEXT NOT NULL,executor_key TEXT NOT NULL,basis TEXT NOT NULL CHECK(basis='task-full-access'),
        revision INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(run_id,call_id,executor_key,revision,basis));
      CREATE INDEX capability_authorization_records_owner ON capability_authorization_records(account_id,executor_key,created_at DESC);
    `
        }
      ]);
    if (version <= 6)
      await db.migrate('capability-permissions', 6, [
        {
          script: true,
          sql: `
      CREATE TABLE capability_permission_decisions (
        run_id TEXT NOT NULL REFERENCES agent_runs(id),call_id TEXT NOT NULL,principal_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,offer_digest TEXT NOT NULL,task_only INTEGER NOT NULL,
        authorization_id TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL,
        PRIMARY KEY(run_id,call_id));
    `
        }
      ]);
    if (version <= 7)
      await db.migrate('capability-permissions', 7, [
        {
          script: true,
          sql: `
      CREATE TABLE capability_task_delegations_resources (
        id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES agent_runs(id),executor_key TEXT NOT NULL,
        capability TEXT NOT NULL,scope TEXT NOT NULL,settings_revision INTEGER NOT NULL,
        policy_revision INTEGER NOT NULL,source_call_id TEXT NOT NULL,created_at TEXT NOT NULL,
        resource_key TEXT NOT NULL DEFAULT '',UNIQUE(run_id,executor_key,capability,resource_key));
      INSERT INTO capability_task_delegations_resources SELECT *,'' FROM capability_task_delegations;
      DROP TABLE capability_task_delegations;
      ALTER TABLE capability_task_delegations_resources RENAME TO capability_task_delegations;
    `
        }
      ]);
    await db.migrate('capability-permissions', 8, [
      {
        script: true,
        sql: `
CREATE TABLE tool_permission_decisions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES agent_runs(id),
  session_id TEXT,
  call_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  executor_key TEXT NOT NULL,
  mode TEXT NOT NULL,
  rule TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('allow','ask','deny')),
  created_at TEXT NOT NULL,
  evidence TEXT NOT NULL,
  UNIQUE(run_id,call_id,evidence)
);
CREATE INDEX tool_permission_decisions_owner ON tool_permission_decisions(owner_id,created_at DESC,id DESC);
`
      }
    ]);
    await migrateLocalOwnerTables(db, 'capability_permissions', [
      { table: 'account_capability_settings', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
      {
        table: 'account_capability_setting_events',
        legacyColumn: 'account_id',
        ownerColumn: 'owner_id'
      },
      {
        table: 'capability_authorization_records',
        legacyColumn: 'account_id',
        ownerColumn: 'owner_id'
      }
    ]);
  }
  async policies(_ids: string[], tenants: string[]) {
    if (tenants.length) throw new Error('local_enterprise_authority_unavailable');
    return [];
  }
  async updateSettings(
    ownerId: string,
    updates: { capability: string; revision: number; scope: CapabilityAuthorizationScope | null }[],
    enabled: boolean,
    verify: () => void | Promise<void>,
    mode: CapabilitySettingMode = enabled ? 'allow' : 'deny',
    executorKey = 'builtin:assistant'
  ) {
    return this.db.coordinate(`capability-settings:${ownerId}`, async () => {
      await verify();
      const now = new Date().toISOString();
      const statements: SqliteStatement[] = [
        {
          sql: `SELECT h.owner_id FROM host_owners h
          JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
          JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
          WHERE h.owner_id=?`,
          params: [ownerId],
          expectRows: 1
        }
      ];
      for (const item of updates) {
        const scope = item.scope ? JSON.stringify(item.scope) : null;
        statements.push(
          {
            sql: `INSERT INTO account_capability_settings(owner_id,capability,enabled,revision,authorization_scope,updated_at,mode,executor_key)
          SELECT ?,?,?,?,?,?,?,? WHERE ?=0 OR EXISTS(SELECT 1 FROM account_capability_settings WHERE owner_id=? AND capability=? AND revision=? AND executor_key=?)
          ON CONFLICT(owner_id,executor_key,capability) DO UPDATE SET enabled=excluded.enabled,revision=excluded.revision,
            authorization_scope=excluded.authorization_scope,updated_at=excluded.updated_at,mode=excluded.mode,migrated_from=NULL
          WHERE account_capability_settings.revision=excluded.revision-1 RETURNING revision`,
            params: [
              ownerId,
              item.capability,
              Number(enabled),
              item.revision + 1,
              scope,
              now,
              mode,
              executorKey,
              item.revision,
              ownerId,
              item.capability,
              item.revision,
              executorKey
            ],
            expectRows: 1
          },
          {
            sql: 'INSERT INTO account_capability_setting_events(id,owner_id,capability,enabled,revision,authorization_scope,created_at,mode,executor_key) VALUES(?,?,?,?,?,?,?,?,?)',
            params: [
              newEntityId(),
              ownerId,
              item.capability,
              Number(enabled),
              item.revision + 1,
              scope,
              now,
              mode,
              executorKey
            ]
          }
        );
      }
      await this.db.transaction(statements);
      return {
        changes: updates.map((i) => ({
          capability: i.capability,
          enabled,
          mode,
          revision: i.revision + 1
        }))
      };
    });
  }
  async executors(tenants: string[]) {
    return (await this.installedExecutors?.(tenants)) ?? [];
  }
  /** Called once the local installation authority is ready, before serving requests. */
  async migrateNativeExecutors() {
    if (!this.installedExecutors) return;
    const previous = (
      await this.db.query(
        "SELECT version FROM keeco_schema_versions WHERE domain='capability-native-executor-snapshot'"
      )
    ).rows[0];
    if (previous) return;
    const accounts = (
      await this.db
        .query(`SELECT DISTINCT m.owner_id,h.tenant_id FROM legacy_account_capability_settings s
      JOIN host_owner_legacy_accounts m ON m.account_id=s.account_id JOIN host_owners h ON h.owner_id=m.owner_id`)
    ).rows;
    const statements: SqliteStatement[] = [];
    for (const account of accounts) {
      for (const executor of await this.installedExecutors([String(account.tenant_id)])) {
        if (!executor.key.startsWith('agent:')) continue;
        statements.push({
          sql: `INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,authorization_scope,mode,migrated_from,updated_at)
          SELECT owner_id,?,capability,CASE WHEN mode='ask' THEN 0 ELSE enabled END,revision,authorization_scope,
          CASE WHEN mode='ask' THEN 'unset' ELSE COALESCE(mode,CASE WHEN enabled=1 THEN 'allow' ELSE 'deny' END) END,'account:agents',updated_at
          FROM (SELECT m.owner_id,s.capability,s.mode,s.enabled,s.revision,s.authorization_scope,s.updated_at FROM legacy_account_capability_settings s JOIN host_owner_legacy_accounts m ON m.account_id=s.account_id) WHERE owner_id=? ON CONFLICT(owner_id,executor_key,capability) DO NOTHING`,
          params: [executor.key, String(account.owner_id)]
        });
      }
    }
    await this.db.migrate('capability-native-executor-snapshot', 1, statements);
  }
  // This fresh local authority has no historical per-agent grants. New grants
  // are the account settings above, shared by the UI and runtime.
  async list(_ownerId: string) {
    return [];
  }
  getRun(id: string) {
    return this.runs.getRun(id);
  }
  async automationConsent(
    run: Parameters<NonNullable<CapabilityPermissionStorage['automationConsent']>>[0]
  ) {
    const tables = await this.db.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('automation_runs','automation_executions')"
    );
    if (tables.rows.length !== 2) return null;
    const row = (
      await this.db.query(
        `SELECT a.facts FROM automation_runs a JOIN automation_executions e ON e.occurrence_id=a.id
      WHERE json_extract(e.record,'$.nativeRunId')=? AND a.tenant_id=? AND a.owner_user_id=? AND json_extract(a.facts,'$.run.status')='running'`,
        [run.id, run.tenantId, run.input.principal?.subject.id ?? '']
      )
    ).rows[0];
    return row ? (JSON.parse(String(row.facts)) as { input: unknown; prepared: unknown }) : null;
  }
  async recordBasis(ownerId: string, record: CapabilityAuthorizationRecord) {
    await this.db.query(
      `INSERT INTO capability_authorization_records(id,owner_id,run_id,call_id,capability,executor_key,basis,revision,created_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,call_id,executor_key,revision,basis) DO NOTHING`,
      [
        record.id,
        ownerId,
        record.runId,
        record.callId,
        record.capability,
        record.executorKey,
        record.basis,
        record.revision,
        record.createdAt
      ]
    );
  }
  async recordToolDecision(owner: string, evidence: string, row: ToolPermissionDecision) {
    await this.db.query(
      `INSERT INTO tool_permission_decisions(id,owner_id,run_id,session_id,call_id,capability,executor_key,mode,rule,decision,created_at,evidence)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,call_id,evidence) DO NOTHING`,
      [
        row.id,
        owner,
        row.runId,
        row.sessionId,
        row.callId,
        row.capability,
        row.executorKey,
        row.mode,
        row.rule,
        row.decision,
        row.createdAt,
        evidence
      ]
    );
  }
  async toolDecisions(owner: string, executor: string | null, before?: string, sessionId?: string) {
    return (
      await this.db.query(
        `SELECT id,run_id AS runId,session_id AS sessionId,call_id AS callId,capability,executor_key AS executorKey,mode,rule,decision,created_at AS createdAt
       FROM tool_permission_decisions WHERE owner_id=? AND (? IS NULL OR executor_key=?) AND (? IS NULL OR id < ?) AND (? IS NULL OR session_id=?) ORDER BY id DESC LIMIT 100`,
        [
          owner,
          executor,
          executor,
          before ?? null,
          before ?? null,
          sessionId ?? null,
          sessionId ?? null
        ]
      )
    ).rows as unknown as ToolPermissionDecision[];
  }
  async records(ownerId: string, executorKey: string): Promise<CapabilityAuthorizationRecord[]> {
    const result = await this.db.query(
      `SELECT id,run_id AS runId,call_id AS callId,capability,executor_key AS executorKey,basis,revision,created_at AS createdAt
      FROM capability_authorization_records WHERE owner_id=? AND (? IS NULL OR executor_key=?) ORDER BY created_at DESC LIMIT 100`,
      [ownerId, executorKey === SYSTEM_PERMISSION_KEY ? null : executorKey, executorKey]
    );
    return result.rows as unknown as CapabilityAuthorizationRecord[];
  }
  async refused(runId: string, executorKey: string, capability: string, settingsRevision: number) {
    return (
      (
        await this.db.query(
          'SELECT 1 FROM capability_run_refusals WHERE run_id=? AND executor_key=? AND capability=? AND settings_revision=?',
          [runId, executorKey, capability, settingsRevision]
        )
      ).rows.length > 0
    );
  }
  async refuse(input: Parameters<NonNullable<CapabilityPermissionStorage['refuse']>>[0]) {
    await this.db.query(
      `INSERT INTO capability_run_refusals(id,run_id,executor_key,capability,settings_revision,policy_revision,source_call_id,created_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(run_id,executor_key,capability) DO UPDATE SET
      settings_revision=excluded.settings_revision,policy_revision=excluded.policy_revision,source_call_id=excluded.source_call_id`,
      [
        input.id,
        input.runId,
        input.executorKey,
        input.capability,
        input.settingsRevision,
        input.policyRevision,
        input.callId,
        new Date().toISOString()
      ]
    );
  }
  async taskGrant(runId: string, executorKey: string, capability: string) {
    const row = (
      await this.db.query(
        "SELECT * FROM capability_task_delegations WHERE run_id=? AND executor_key=? AND capability=? AND resource_key='' AND json_extract(scope,'$.revokedAt') IS NULL",
        [runId, executorKey, capability]
      )
    ).rows[0];
    return row
      ? {
          scope: JSON.parse(String(row.scope)),
          settingsRevision: Number(row.settings_revision),
          policyRevision: Number(row.policy_revision)
        }
      : null;
  }

  private async priorDecision(input: RememberInput) {
    const row = (
      await this.db.query(
        `SELECT authorization_id,revision FROM capability_permission_decisions
      WHERE run_id=? AND call_id=? AND principal_id=? AND request_digest=? AND offer_digest=? AND task_only=?`,
        [
          input.run.id,
          input.callId,
          input.principal.subject.id,
          input.digest,
          input.offerDigest,
          input.taskOnly ? 1 : 0
        ]
      )
    ).rows[0];
    return row ? { id: String(row.authorization_id), revision: Number(row.revision) } : null;
  }

  private async grantStatements(
    input: RememberInput,
    current: RunRecord,
    tool: string,
    args: Record<string, unknown>
  ) {
    const { run, callId, digest, principal, taskOnly } = input;
    const now = new Date().toISOString();
    const offer = await input.offer(current, tool, args);
    if (
      !offer ||
      permissionDigest(offer) !== input.offerDigest ||
      offer.scope.kind !== 'resources' ||
      (taskOnly ? !offer.canAllowTask : !offer.canRemember)
    )
      throw new Error('permission_offer_changed');
    const taskCapability = taskGrantCapability(offer);
    const resourceKey = officeTaskResourceKey(offer.scope, callId);
    const identity = await this.identity(permissionSource(principal));
    const revision = (offer.settingsRevision ?? 0) + 1;
    const settingsTarget = await input.settingsTarget(tool, args);
    const taskExecutor = taskPermissionKey(offer.executorKey, settingsTarget.executorKey);
    const existing = taskOnly
      ? (
          await this.db.query(
            'SELECT id FROM capability_task_delegations WHERE run_id=? AND executor_key=? AND capability=? AND resource_key=?',
            [run.id, taskExecutor, taskCapability, resourceKey]
          )
        ).rows[0]
      : undefined;
    const id = existing ? String(existing.id) : newEntityId();
    const statements: SqliteStatement[] = [];
    // The offer revision comes from the application's policy when present,
    // while the task delegation remains bound to its actual executor/tool.
    if (taskOnly)
      statements.push(
        {
          sql: `INSERT INTO capability_task_delegations(id,run_id,executor_key,capability,scope,settings_revision,policy_revision,source_call_id,created_at,resource_key)
          VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,executor_key,capability,resource_key) DO UPDATE SET
          scope=excluded.scope,settings_revision=excluded.settings_revision,policy_revision=excluded.policy_revision,source_call_id=excluded.source_call_id`,
          params: [
            id,
            run.id,
            taskExecutor,
            taskCapability,
            JSON.stringify(offer.scope),
            offer.settingsRevision ?? 0,
            current.approvalPolicy?.revision ?? 0,
            callId,
            now,
            resourceKey
          ]
        },
        {
          sql: `SELECT 1 WHERE COALESCE((SELECT revision FROM account_capability_settings WHERE owner_id=? AND executor_key=? AND capability=?),0)=?`,
          params: [
            identity.ownerId,
            settingsTarget.executorKey ?? offer.executorKey,
            settingsTarget.capability,
            offer.settingsRevision ?? 0
          ],
          expectRows: 1
        }
      );
    else {
      const scope = JSON.stringify({
        contextIds: offer.scope.contextIds,
        ...(offer.scope.contractDigests
          ? { contractDigests: [...offer.scope.contractDigests] }
          : {}),
        ...(offer.scope.definitionDigest ? { definitionDigest: offer.scope.definitionDigest } : {})
      });
      statements.push(
        {
          sql: `INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,authorization_scope,mode,updated_at)
            VALUES(?,?,?,1,?,?,'allow',?) ON CONFLICT(owner_id,executor_key,capability) DO UPDATE SET
            enabled=1,revision=excluded.revision,authorization_scope=excluded.authorization_scope,mode='allow',migrated_from=NULL,updated_at=excluded.updated_at
            WHERE account_capability_settings.revision=excluded.revision-1 RETURNING revision`,
          params: [
            identity.ownerId,
            settingsTarget.executorKey ?? offer.executorKey,
            settingsTarget.capability,
            revision,
            scope,
            now
          ],
          expectRows: 1
        },
        {
          sql: `INSERT INTO account_capability_setting_events(id,owner_id,executor_key,capability,enabled,revision,authorization_scope,mode,created_at)
            VALUES(?,?,?,?,1,?,?,'allow',?)`,
          params: [
            id,
            identity.ownerId,
            settingsTarget.executorKey ?? offer.executorKey,
            settingsTarget.capability,
            revision,
            scope,
            now
          ]
        }
      );
    }
    statements.push({
      sql: `INSERT INTO capability_permission_decisions(run_id,call_id,principal_id,request_digest,offer_digest,task_only,authorization_id,revision,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
      params: [
        run.id,
        callId,
        principal.subject.id,
        digest,
        input.offerDigest,
        taskOnly ? 1 : 0,
        id,
        taskOnly ? 1 : revision,
        now
      ]
    });
    return { authorization: { id, revision: taskOnly ? 1 : revision }, statements };
  }

  async reject(input: import('./capability-permissions-core.js').CapabilityRejectionInput) {
    const { run, callId, digest, principal } = input;
    await this.identity(permissionSource(principal));
    const statements = async (
      current: RunRecord,
      tool: string,
      args: Record<string, unknown>
    ): Promise<SqliteStatement[]> => {
      const value = await input.refusal(current, tool, args);
      return value
        ? [
            {
              sql: `INSERT INTO capability_run_refusals(id,run_id,executor_key,capability,settings_revision,policy_revision,source_call_id,created_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(run_id,executor_key,capability) DO UPDATE SET
        settings_revision=excluded.settings_revision,policy_revision=excluded.policy_revision,source_call_id=excluded.source_call_id`,
              params: [
                value.id,
                value.runId,
                value.executorKey,
                value.capability,
                value.settingsRevision,
                value.policyRevision,
                value.callId,
                new Date().toISOString()
              ]
            }
          ]
        : [];
    };
    if ((await this.runs.listCalls(run.id)).some((call) => call.id === callId)) {
      if (!this.runs.decideApprovalWithAuthorization)
        throw new Error('permission_rejection_unavailable');
      const result = await this.runs.decideApprovalWithAuthorization(
        {
          runId: run.id,
          callId,
          requestDigest: digest,
          decision: 'rejected',
          principal,
          now: new Date()
        },
        async (current, call, outcome) =>
          outcome === 'decided'
            ? statements(current, call.capabilityId, toolUserArguments(call.input))
            : []
      );
      if (result.outcome === 'rejected') throw new Error('permission_request_stale');
      return;
    }
    await this.db.coordinate(`agent-run:${run.id}`, async () => {
      const current = await this.runs.getRun(run.id);
      if (
        !current ||
        current.status !== 'running' ||
        current.barrier.active ||
        current.input.principal?.subject.id !== principal.subject.id ||
        current.tenantId !== principal.tenantId ||
        current.workspaceId !== principal.workspaceId
      )
        throw new Error('permission_request_stale');
      const row = (
        await this.db.query('SELECT * FROM agent_run_tool_approvals WHERE run_id=? AND call_id=?', [
          run.id,
          callId
        ])
      ).rows[0];
      const now = new Date().toISOString();
      if (
        !row ||
        row.status !== 'pending' ||
        row.arguments_digest !== digest ||
        String(row.expires_at) <= now
      )
        throw new Error('permission_request_stale');
      const refusal = await statements(
        current,
        String(row.tool_name),
        JSON.parse(String(row.arguments_json ?? '{}'))
      );
      await this.db.transaction([
        ...refusal,
        {
          sql: `UPDATE agent_run_tool_approvals SET status='rejected',decided_at=?,decided_by=?
        WHERE run_id=? AND call_id=? AND status='pending' AND arguments_digest=? AND expires_at>? RETURNING call_id`,
          params: [now, principal.subject.id, run.id, callId, digest, now],
          expectRows: 1
        }
      ]);
    });
  }

  async remember(input: RememberInput) {
    const { run, callId, digest, principal } = input;
    await this.identity(permissionSource(principal));
    const legacy = (await this.runs.listCalls(run.id)).find((call) => call.id === callId);
    if (legacy) {
      if (!this.runs.decideApprovalWithAuthorization)
        throw new Error('persistent_permission_unavailable');
      let authorization: { id: string; revision: number } | undefined;
      const decision = await this.runs.decideApprovalWithAuthorization(
        {
          runId: run.id,
          callId,
          requestDigest: digest,
          decision: 'approved',
          principal,
          now: new Date()
        },
        async (current, call, outcome) => {
          if (outcome === 'duplicate') {
            authorization = (await this.priorDecision(input)) ?? undefined;
            if (!authorization) throw new Error('permission_request_stale');
            return [];
          }
          if (call.approval?.reason === 'mandatory-confirmation')
            throw new Error('persistent_permission_not_allowed');
          const prepared = await this.grantStatements(
            input,
            current,
            call.capabilityId,
            toolUserArguments(call.input)
          );
          authorization = prepared.authorization;
          return prepared.statements;
        }
      );
      if (!authorization || !['decided', 'duplicate'].includes(decision.outcome))
        throw new Error('permission_request_stale');
      return authorization;
    }
    return this.db.coordinate(`agent-run:${run.id}`, async () => {
      const current = await this.runs.getRun(run.id);
      if (
        !current ||
        current.status !== 'running' ||
        current.barrier.active ||
        current.input.principal?.subject.id !== principal.subject.id ||
        current.tenantId !== principal.tenantId ||
        current.workspaceId !== principal.workspaceId
      )
        throw new Error('permission_request_stale');
      const row = (
        await this.db.query('SELECT * FROM agent_run_tool_approvals WHERE run_id=? AND call_id=?', [
          run.id,
          callId
        ])
      ).rows[0];
      const now = new Date().toISOString();
      if (
        !row ||
        row.status !== 'pending' ||
        row.arguments_digest !== digest ||
        String(row.expires_at) <= now
      ) {
        if (
          row?.status === 'approved' &&
          row.decided_by === principal.subject.id &&
          row.arguments_digest === digest
        ) {
          const prior = await this.priorDecision(input);
          if (prior) return prior;
        }
        throw new Error('permission_request_stale');
      }
      if (row.reason === 'mandatory-confirmation')
        throw new Error('persistent_permission_not_allowed');
      const prepared = await this.grantStatements(
        input,
        current,
        String(row.tool_name),
        JSON.parse(String(row.arguments_json ?? '{}'))
      );
      const statements: SqliteStatement[] = [
        {
          sql: `UPDATE agent_run_tool_approvals SET status='approved',decided_at=?,decided_by=?
          WHERE run_id=? AND call_id=? AND arguments_digest=? AND status='pending' AND expires_at>?
          AND EXISTS(SELECT 1 FROM agent_runs r WHERE r.id=? AND r.status='running'
            AND json_extract(r.barrier,'$.active')=0 AND COALESCE(json_extract(r.approval_policy,'$.revision'),0)=?) RETURNING call_id`,
          params: [
            now,
            principal.subject.id,
            run.id,
            callId,
            digest,
            now,
            run.id,
            current.approvalPolicy?.revision ?? 0
          ],
          expectRows: 1
        }
      ];
      await this.db.transaction([...statements, ...prepared.statements]);
      return prepared.authorization;
    });
  }
  async grantDecision(runId: string, callId: string) {
    return (
      (
        await this.db.query(
          'SELECT 1 FROM capability_permission_decisions WHERE run_id=? AND call_id=?',
          [runId, callId]
        )
      ).rows.length > 0
    );
  }
  async approvedCall(runId: string, callId: string) {
    const row = (
      await this.db.query(
        `SELECT tool_name,arguments_json,decided_by,status FROM agent_run_tool_approvals WHERE run_id=? AND call_id=?`,
        [runId, callId]
      )
    ).rows[0];
    if (row)
      return row.status === 'approved'
        ? {
            tool: String(row.tool_name),
            args: JSON.parse(String(row.arguments_json ?? '{}')) as Record<string, unknown>,
            decidedBy: row.decided_by === null ? null : String(row.decided_by)
          }
        : null;
    const call = (await this.runs.listCalls(runId)).find((c) => c.id === callId);
    return call?.approval?.status === 'approved'
      ? {
          tool: call.capabilityId,
          args: toolUserArguments(call.input),
          decidedBy: call.approval.decidedBy
        }
      : null;
  }
}
