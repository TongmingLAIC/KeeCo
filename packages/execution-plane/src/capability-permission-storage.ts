import { TaskDelegationManagement } from './task-delegation-management.js';
import type {
  CapabilityAuthorization,
  CapabilityAuthorizationRecord,
  CapabilityAuthorizationScope,
  CapabilityPermissionStorage,
  CapabilityRejectionInput,
  CapabilitySettingMode,
  PermissionScope,
  ToolPermissionDecision
} from './capability-permissions-core.js';
import { taskGrantCapability, SYSTEM_PERMISSION_KEY } from './capability-permissions-core.js';
import { OfficeTaskPermissionEvidence, officeTaskResourceKey } from './office-task-permission.js';
import { readSessionTaskLineage, type TaskEvidenceQuery } from './session-task-lineage.js';
import { newEntityId } from '@keeco/ids';
import { permissionDigest, permissionSource } from '@keeco/plugin-permissions';
import type { IdentityAuthentication } from '@keeco/identity';
import {
  toolUserArguments,
  type ExecutionPrincipal,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime/portable';
import {
  defineTable,
  type CommitFence,
  type EngineStatement,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';

export type PermissionRuns = Pick<RunStore, 'getRun' | 'listCalls' | 'revalidateSessionRun'> & {
  /** The run store's approval decision; the returned statements commit with it. */
  decideApprovalWithAuthorization?(
    input: Parameters<RunStore['decideApproval']>[0],
    persist: (
      run: RunRecord,
      call: Awaited<ReturnType<RunStore['listCalls']>>[number],
      outcome: 'decided' | 'duplicate'
    ) => Promise<readonly EngineStatement[]>
  ): ReturnType<RunStore['decideApproval']>;
};
type ExecutorSource = (tenants: string[]) => Promise<{ key: string; name: string }[]>;
type TaskApprovalInput = Parameters<NonNullable<CapabilityPermissionStorage['approveTask']>>[0];

/**
 * Who owns the permission records. The desktop and mobile hosts keep them for
 * their one device owner and have no enterprise authority; the Web host keeps
 * them for the account its account directory resolves, which the caller
 * proves before it reaches this storage.
 */
export type CapabilityPermissionHost =
  | {
      readonly owner: 'local-owner';
      readonly installedExecutors?: ExecutorSource | undefined;
      readonly sessionFolder?: CapabilityPermissionStorage['sessionFolder'];
      /** Task evidence readers over this database, in the dialect their SQL is written for. */
      readonly taskEvidence?: { readonly query: TaskEvidenceQuery; readonly sqlite: boolean };
    }
  | { readonly owner: 'account' };

const json = (value: EngineValue | undefined) =>
  value === null || value === undefined ? null : JSON.parse(String(value));
const flag = (value: EngineValue | undefined) => value === 1;
const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(',');

const OWNER_GUARD = `SELECT h.owner_id FROM host_owners h
  JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
  JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
  WHERE h.owner_id=?`;

/** Human application policy needs the original device owner and settings, independently of Run execution. */
export class OwnerApplicationSettings {
  constructor(
    protected readonly engine: StorageEngine,
    private readonly fence?: CommitFence
  ) {}

  async withApplicationPolicy<T>(
    source: IdentityAuthentication,
    binding: { ownerId: string; itemId: string },
    _capability: string,
    task: () => Promise<T>
  ): Promise<T> {
    const { ownerId } = await this.identity(source);
    if (ownerId !== binding.ownerId) throw new Error('application_policy_owner_changed');
    if (!this.fence) throw new Error('application_policy_guard_unavailable');
    return this.fence(
      [
        {
          sql: `SELECT h.owner_id FROM host_owners h JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id
        JOIN identity_tenants t ON t.id=h.tenant_id WHERE h.owner_id=? AND u.id=? AND u.status='active' AND t.status='active'`,
          params: [ownerId, String(source)],
          expectRows: 1
        }
      ],
      task
    );
  }
  async identity(source: IdentityAuthentication) {
    // Account-session proofs cannot authenticate a device owner.
    if (typeof source !== 'string') throw new Error('local_owner_authentication_required');
    const row = (
      await this.engine.query(
        `SELECT h.owner_id,u.id,u.tenant_id,u.display_name AS name
      FROM host_owners h JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
      JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
      WHERE u.id=?`,
        [source]
      )
    ).rows[0];
    if (!row) throw new Error('local_owner_authentication_required');
    return {
      ownerId: String(row['owner_id']),
      contexts: [
        {
          id: String(row['id']),
          tenantId: String(row['tenant_id']),
          name: String(row['name']),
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
      await this.engine.query(
        `SELECT capability,enabled,mode,revision,authorization_scope,migrated_from FROM account_capability_settings
        WHERE owner_id=? AND executor_key=? AND capability IN (${placeholders(ids.length)})`,
        [ownerId, executorKey, ...ids]
      )
    ).rows;
    return rows.map((r) => ({
      capability: String(r['capability']),
      migrated_from: r['migrated_from'] === null ? null : String(r['migrated_from']),
      enabled: flag(r['enabled']),
      mode: r['mode'] as CapabilitySettingMode | null,
      revision: Number(r['revision']),
      authorization_scope: json(r['authorization_scope']) as CapabilityAuthorizationScope | null
    }));
  }
}

/** Storage only. Grant semantics and runtime checks remain in CapabilityPermissions. */
export class SqlCapabilityPermissionStorage
  extends OwnerApplicationSettings
  implements CapabilityPermissionStorage
{
  readonly sessionFolder?: CapabilityPermissionStorage['sessionFolder'];
  readonly sessionTaskLineage?: (run: RunRecord) => Promise<RunRecord[]>;
  readonly taskDelegations?: TaskDelegationManagement;
  readonly officeTasks?: OfficeTaskPermissionEvidence;

  constructor(
    engine: StorageEngine,
    private readonly runs: PermissionRuns,
    private readonly host: CapabilityPermissionHost,
    fence?: CommitFence
  ) {
    super(engine, fence);
    if (host.owner === 'local-owner') {
      this.sessionFolder = host.sessionFolder;
      const evidence = host.taskEvidence;
      if (evidence) {
        this.sessionTaskLineage = (run) =>
          readSessionTaskLineage(run, runs, evidence.query, evidence.sqlite);
        this.taskDelegations = new TaskDelegationManagement(evidence.query, evidence.sqlite);
        this.officeTasks = new OfficeTaskPermissionEvidence(evidence.query, runs, evidence.sqlite);
      }
    }
  }

  private get local() {
    return this.host.owner === 'local-owner';
  }

  async policies(ids: string[], tenants: string[]) {
    if (this.local) {
      if (tenants.length) throw new Error('local_enterprise_authority_unavailable');
      return [];
    }
    if (!ids.length || !tenants.length) return [];
    const { rows } = await this.engine.query(
      `SELECT capability,tenant_id,allow_use,allow_delegation,allow_persistent,require_confirmation,revision
       FROM capability_enterprise_policies
       WHERE capability IN (${placeholders(ids.length)}) AND tenant_id IN (${placeholders(tenants.length)})`,
      [...ids, ...tenants]
    );
    return rows.map((r) => ({
      capability: String(r['capability']),
      tenant_id: String(r['tenant_id']),
      allow_use: flag(r['allow_use']),
      allow_delegation: flag(r['allow_delegation']),
      allow_persistent: flag(r['allow_persistent']),
      require_confirmation: flag(r['require_confirmation']),
      revision: Number(r['revision'])
    }));
  }
  async updateSettings(
    ownerId: string,
    updates: { capability: string; revision: number; scope: CapabilityAuthorizationScope | null }[],
    enabled: boolean,
    verify: () => void | Promise<void>,
    mode: CapabilitySettingMode = enabled ? 'allow' : 'deny',
    executorKey = 'builtin:assistant'
  ) {
    // The Web host's settings commit with its account authority and policy evidence.
    if (!this.local) throw new Error('managed_authorization_storage_required');
    return this.engine.coordinate(`capability-settings:${ownerId}`, async () => {
      await verify();
      const now = new Date().toISOString();
      const statements: EngineStatement[] = [
        { sql: OWNER_GUARD, params: [ownerId], expectRows: 1 }
      ];
      for (const item of updates) {
        const scope = item.scope ? JSON.stringify(item.scope) : null;
        if (item.revision !== 0)
          statements.push({
            sql: 'SELECT revision FROM account_capability_settings WHERE owner_id=? AND executor_key=? AND capability=? AND revision=?',
            params: [ownerId, executorKey, item.capability, item.revision],
            expectRows: 1
          });
        statements.push(
          {
            sql: `INSERT INTO account_capability_settings(owner_id,capability,enabled,revision,authorization_scope,updated_at,mode,executor_key)
          VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(owner_id,executor_key,capability) DO UPDATE SET enabled=excluded.enabled,revision=excluded.revision,
            authorization_scope=excluded.authorization_scope,updated_at=excluded.updated_at,mode=excluded.mode,migrated_from=NULL
          WHERE account_capability_settings.revision=excluded.revision-1`,
            params: [
              ownerId,
              item.capability,
              Number(enabled),
              item.revision + 1,
              scope,
              now,
              mode,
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
      await this.engine.transaction(statements);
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
    if (this.host.owner === 'local-owner')
      return (await this.host.installedExecutors?.(tenants)) ?? [];
    if (!tenants.length) return [];
    const { rows } = await this.engine.query(
      `SELECT i.id,i.agent_id,a.name FROM agent_installations i
      JOIN agents a ON a.id=i.agent_id WHERE i.tenant_id IN (${placeholders(tenants.length)}) AND i.status='installed'
      ORDER BY a.name,i.id`,
      tenants
    );
    return rows.map((r) => ({
      key: `agent:${String(r['agent_id'])}:${String(r['id'])}`,
      name: String(r['name'])
    }));
  }
  async list(ownerId: string): Promise<CapabilityAuthorization[]> {
    if (this.local) return [];
    const { rows } = await this.engine.query(
      'SELECT * FROM capability_authorizations WHERE account_id=? ORDER BY updated_at DESC LIMIT 500',
      [ownerId]
    );
    return rows.map((r) => ({
      id: String(r['id']),
      executorKey: String(r['executor_key']),
      capability: String(r['capability']),
      scope: json(r['scope']) as PermissionScope,
      revision: Number(r['revision']),
      revokedAt: r['revoked_at'] === null ? null : String(r['revoked_at']),
      createdAt: String(r['created_at']),
      sourceRunId: r['source_run_id'] === null ? null : String(r['source_run_id'])
    }));
  }
  getRun(id: string) {
    return this.runs.getRun(id);
  }
  private automationTables = false;
  async automationConsent(
    run: Parameters<NonNullable<CapabilityPermissionStorage['automationConsent']>>[0]
  ) {
    // A host without the automation domain has no occurrence to consent.
    if (!this.automationTables) {
      for (const table of ['automation_runs', 'automation_executions'])
        if (!(await this.engine.describe(table)).length) return null;
      this.automationTables = true;
    }
    const row = (
      await this.engine.query(
        `SELECT a.input,a.prepared FROM automation_runs a JOIN automation_executions e ON e.occurrence_id=a.id
      WHERE e.native_run_id=? AND a.tenant_id=? AND a.owner_user_id=? AND a.status='running'`,
        [run.id, run.tenantId, run.input.principal?.subject.id ?? '']
      )
    ).rows[0];
    return row ? { input: json(row['input']), prepared: json(row['prepared']) } : null;
  }
  async recordBasis(ownerId: string, record: CapabilityAuthorizationRecord) {
    await this.engine.query(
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
    await this.engine.query(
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
    const { rows } = await this.engine.query(
      `SELECT id,run_id,session_id,call_id,capability,executor_key,mode,rule,decision,created_at
       FROM tool_permission_decisions WHERE owner_id=? AND (CAST(? AS TEXT) IS NULL OR executor_key=?)
       AND (CAST(? AS TEXT) IS NULL OR id < ?) AND (CAST(? AS TEXT) IS NULL OR session_id=?)
       ORDER BY id DESC LIMIT 100`,
      [
        owner,
        executor,
        executor,
        before ?? null,
        before ?? null,
        sessionId ?? null,
        sessionId ?? null
      ]
    );
    return rows.map((r): ToolPermissionDecision => ({
      id: String(r['id']),
      runId: String(r['run_id']),
      sessionId: r['session_id'] === null ? null : String(r['session_id']),
      callId: String(r['call_id']),
      capability: String(r['capability']),
      executorKey: String(r['executor_key']),
      mode: r['mode'] as ToolPermissionDecision['mode'],
      rule: r['rule'] as ToolPermissionDecision['rule'],
      decision: r['decision'] as ToolPermissionDecision['decision'],
      createdAt: String(r['created_at'])
    }));
  }
  async records(ownerId: string, executorKey: string): Promise<CapabilityAuthorizationRecord[]> {
    const executor = executorKey === SYSTEM_PERMISSION_KEY ? null : executorKey;
    const { rows } = await this.engine.query(
      `SELECT id,run_id,call_id,capability,executor_key,basis,revision,created_at
      FROM capability_authorization_records WHERE owner_id=? AND (CAST(? AS TEXT) IS NULL OR executor_key=?)
      ORDER BY created_at DESC LIMIT 100`,
      [ownerId, executor, executor]
    );
    return rows.map((r) => ({
      id: String(r['id']),
      runId: String(r['run_id']),
      callId: String(r['call_id']),
      capability: String(r['capability']),
      executorKey: String(r['executor_key']),
      basis: r['basis'] as CapabilityAuthorizationRecord['basis'],
      revision: Number(r['revision']),
      createdAt: String(r['created_at'])
    }));
  }
  async refused(runId: string, executorKey: string, capability: string, settingsRevision: number) {
    return (
      (
        await this.engine.query(
          'SELECT 1 FROM capability_run_refusals WHERE run_id=? AND executor_key=? AND capability=? AND settings_revision=?',
          [runId, executorKey, capability, settingsRevision]
        )
      ).rows.length > 0
    );
  }
  private refusalStatement(
    input: Parameters<NonNullable<CapabilityPermissionStorage['refuse']>>[0]
  ) {
    return {
      sql: `INSERT INTO capability_run_refusals(id,run_id,executor_key,capability,settings_revision,policy_revision,source_call_id,created_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(run_id,executor_key,capability) DO UPDATE SET
      settings_revision=excluded.settings_revision,policy_revision=excluded.policy_revision,source_call_id=excluded.source_call_id`,
      params: [
        input.id,
        input.runId,
        input.executorKey,
        input.capability,
        input.settingsRevision,
        input.policyRevision,
        input.callId,
        new Date().toISOString()
      ]
    };
  }
  async refuse(input: Parameters<NonNullable<CapabilityPermissionStorage['refuse']>>[0]) {
    const statement = this.refusalStatement(input);
    await this.engine.query(statement.sql, statement.params);
  }
  async taskGrant(runId: string, executorKey: string, capability: string) {
    // At most one row per resource key; a revoked grant keeps its row.
    const row = (
      await this.engine.query(
        "SELECT scope,settings_revision,policy_revision FROM capability_task_delegations WHERE run_id=? AND executor_key=? AND capability=? AND resource_key=''",
        [runId, executorKey, capability]
      )
    ).rows[0];
    const scope = row && (json(row['scope']) as (PermissionScope & { revokedAt?: unknown }) | null);
    return scope && (scope.revokedAt === undefined || scope.revokedAt === null)
      ? {
          scope: scope as PermissionScope,
          settingsRevision: Number(row['settings_revision']),
          policyRevision: Number(row['policy_revision'])
        }
      : null;
  }

  private async priorDecision(input: TaskApprovalInput) {
    const row = (
      await this.engine.query(
        `SELECT authorization_id,revision FROM capability_permission_decisions
      WHERE run_id=? AND call_id=? AND principal_id=? AND request_digest=? AND offer_digest=? AND task_only=?`,
        [input.run.id, input.callId, input.principal.subject.id, input.digest, input.offerDigest, 1]
      )
    ).rows[0];
    return row ? { id: String(row['authorization_id']), revision: Number(row['revision']) } : null;
  }

  /**
   * The Run is live, unfenced and as the offer saw it. Writing its row first
   * holds it until this transaction ends, against every writer of the Run.
   */
  private async holdLiveRun(
    tx: StorageTransaction,
    seen: RunRecord,
    principal: ExecutionPrincipal
  ): Promise<void> {
    const row = (
      await tx.query(
        `UPDATE agent_runs SET status=status WHERE id=? AND tenant_id=? AND workspace_id=? AND status='running'
        RETURNING barrier,approval_policy,input,binding`,
        [seen.id, principal.tenantId, principal.workspaceId]
      )
    ).rows[0];
    if (!row) throw new Error('permission_request_stale');
    const barrier = json(row['barrier']) as { active?: boolean } | null;
    const policy = json(row['approval_policy']) as { revision?: number } | null;
    const live = json(row['input']) as RunRecord['input'] | null;
    const binding = json(row['binding']) as RunRecord['binding'] | null;
    if (
      barrier?.active !== false ||
      (policy?.revision ?? 0) !== (seen.approvalPolicy?.revision ?? 0) ||
      live?.principal?.subject.id !== principal.subject.id ||
      permissionDigest(live.principal) !== permissionDigest(seen.input.principal) ||
      (binding?.closureDigest ?? null) !== (seen.binding?.closureDigest ?? null)
    )
      throw new Error('permission_request_stale');
  }

  private async grantStatements(
    input: TaskApprovalInput,
    current: RunRecord,
    tool: string,
    args: Record<string, unknown>
  ) {
    const { run, callId, digest, principal } = input;
    const now = new Date().toISOString();
    const offer = await input.offer(current, tool, args);
    if (
      !offer?.canAllowTask ||
      permissionDigest(offer) !== input.offerDigest ||
      offer.scope.kind !== 'resources'
    )
      throw new Error('permission_offer_changed');
    const taskCapability = taskGrantCapability(offer);
    const resourceKey = officeTaskResourceKey(offer.scope, callId);
    const owner: EngineStatement[] = [];
    if (this.local) {
      const { ownerId } = await this.identity(permissionSource(principal));
      owner.push({
        sql: `SELECT 1 FROM host_owners h JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id
          JOIN identity_tenants t ON t.id=h.tenant_id
          WHERE h.owner_id=? AND u.id=? AND u.tenant_id=? AND u.status='active' AND t.status='active'`,
        params: [ownerId, principal.subject.id, principal.tenantId],
        expectRows: 1
      });
    }
    const existing = (
      await this.engine.query(
        'SELECT id FROM capability_task_delegations WHERE run_id=? AND executor_key=? AND capability=? AND resource_key=?',
        [run.id, offer.executorKey, taskCapability, resourceKey]
      )
    ).rows[0];
    const id = existing ? String(existing['id']) : newEntityId();
    const statements: EngineStatement[] = [
      ...owner,
      {
        sql: `INSERT INTO capability_task_delegations(id,run_id,executor_key,capability,scope,settings_revision,policy_revision,source_call_id,created_at,resource_key)
          VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,executor_key,capability,resource_key) DO UPDATE SET
          scope=excluded.scope,settings_revision=excluded.settings_revision,policy_revision=excluded.policy_revision,source_call_id=excluded.source_call_id`,
        params: [
          id,
          run.id,
          offer.executorKey,
          taskCapability,
          JSON.stringify(offer.scope),
          offer.settingsRevision ?? 0,
          current.approvalPolicy?.revision ?? 0,
          callId,
          now,
          resourceKey
        ]
      },
      // The decision names the grant row that this approval actually wrote.
      {
        sql: 'SELECT id FROM capability_task_delegations WHERE id=? AND run_id=? AND executor_key=? AND capability=? AND resource_key=?',
        params: [id, run.id, offer.executorKey, taskCapability, resourceKey],
        expectRows: 1
      },
      {
        sql: `INSERT INTO capability_permission_decisions(run_id,call_id,principal_id,request_digest,offer_digest,task_only,authorization_id,revision,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`,
        params: [run.id, callId, principal.subject.id, digest, input.offerDigest, 1, id, 1, now]
      }
    ];
    return { authorization: { id, revision: 1 }, statements };
  }

  /** The pending human approval of a running call, read under the Run's key. */
  private async pendingApproval(run: RunRecord, callId: string, principal: ExecutionPrincipal) {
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
      await this.engine.query(
        'SELECT tool_name,arguments_json,arguments_digest,status,reason,decided_by,expires_at FROM agent_run_tool_approvals WHERE run_id=? AND call_id=?',
        [run.id, callId]
      )
    ).rows[0];
    return { current, row, now: await this.engine.now() };
  }

  private decideApproval(
    run: RunRecord,
    callId: string,
    digest: string,
    principal: ExecutionPrincipal,
    decision: 'approved' | 'rejected',
    writes: readonly EngineStatement[]
  ) {
    return this.engine.transact(async (tx) => {
      await this.holdLiveRun(tx, run, principal);
      const decidedAt = await tx.now();
      await tx.transaction([
        ...writes,
        {
          sql: `UPDATE agent_run_tool_approvals SET status=?,decided_at=?,decided_by=?
          WHERE run_id=? AND call_id=? AND arguments_digest=? AND status='pending' AND expires_at>?`,
          params: [decision, decidedAt, principal.subject.id, run.id, callId, digest, decidedAt],
          expectRows: 1
        }
      ]);
    });
  }

  async reject(input: CapabilityRejectionInput) {
    const { run, callId, digest, principal } = input;
    if (this.local) await this.identity(permissionSource(principal));
    const statements = async (
      current: RunRecord,
      tool: string,
      args: Record<string, unknown>
    ): Promise<EngineStatement[]> => {
      const value = await input.refusal(current, tool, args);
      return value ? [this.refusalStatement(value)] : [];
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
    await this.engine.coordinate(`agent-run:${run.id}`, async () => {
      const { current, row, now } = await this.pendingApproval(run, callId, principal);
      if (
        !row ||
        row['status'] !== 'pending' ||
        row['arguments_digest'] !== digest ||
        !(Date.parse(String(row['expires_at'])) > Date.parse(now))
      )
        throw new Error('permission_request_stale');
      const refusal = await statements(
        current,
        String(row['tool_name']),
        json(row['arguments_json'] ?? '{}') ?? {}
      );
      await this.decideApproval(current, callId, digest, principal, 'rejected', refusal);
    });
  }

  async approveTask(input: TaskApprovalInput) {
    const { run, callId, digest, principal } = input;
    if (this.local) await this.identity(permissionSource(principal));
    const legacy = (await this.runs.listCalls(run.id)).find((call) => call.id === callId);
    if (legacy) {
      if (!this.runs.decideApprovalWithAuthorization)
        throw new Error('task_authorization_unavailable');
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
            throw new Error('task_authorization_not_allowed');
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
    return this.engine.coordinate(`agent-run:${run.id}`, async () => {
      const { current, row, now } = await this.pendingApproval(run, callId, principal);
      if (
        !row ||
        row['status'] !== 'pending' ||
        row['arguments_digest'] !== digest ||
        !(Date.parse(String(row['expires_at'])) > Date.parse(now))
      ) {
        if (
          row?.['status'] === 'approved' &&
          row['decided_by'] === principal.subject.id &&
          row['arguments_digest'] === digest
        ) {
          const prior = await this.priorDecision(input);
          if (prior) return prior;
        }
        throw new Error('permission_request_stale');
      }
      if (row['reason'] === 'mandatory-confirmation')
        throw new Error('task_authorization_not_allowed');
      const prepared = await this.grantStatements(
        input,
        current,
        String(row['tool_name']),
        json(row['arguments_json'] ?? '{}') ?? {}
      );
      await this.decideApproval(
        current,
        callId,
        digest,
        principal,
        'approved',
        prepared.statements
      );
      return prepared.authorization;
    });
  }
  async grantDecision(runId: string, callId: string) {
    return (
      (
        await this.engine.query(
          'SELECT 1 FROM capability_permission_decisions WHERE run_id=? AND call_id=?',
          [runId, callId]
        )
      ).rows.length > 0
    );
  }
  async approvedCall(runId: string, callId: string) {
    const row = (
      await this.engine.query(
        'SELECT tool_name,arguments_json,decided_by,status FROM agent_run_tool_approvals WHERE run_id=? AND call_id=?',
        [runId, callId]
      )
    ).rows[0];
    if (row)
      return row['status'] === 'approved'
        ? {
            tool: String(row['tool_name']),
            args: (json(row['arguments_json'] ?? '{}') ?? {}) as Record<string, unknown>,
            decidedBy: row['decided_by'] === null ? null : String(row['decided_by'])
          }
        : null;
    const call = (await this.runs.listCalls(runId)).find((c) => c.id === callId);
    return call?.approval?.status === 'approved'
      ? {
          tool: call.capabilityId,
          args: toolUserArguments(call.input),
          decidedBy: call.approval.decidedBy,
          ledger: 'call' as const
        }
      : null;
  }
}

const text = { type: 'text' } as const;
const integer = { type: 'integer' } as const;
const timestamp = { type: 'timestamp' } as const;

export const toolPermissionDecisionsTable = defineTable({
  name: 'tool_permission_decisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_id: text,
    run_id: text,
    session_id: { type: 'text', nullable: true },
    call_id: text,
    capability: text,
    executor_key: text,
    mode: text,
    rule: text,
    decision: text,
    created_at: timestamp,
    evidence: text
  },
  unique: [['run_id', 'call_id', 'evidence']]
});

export const capabilityRunRefusalsTable = defineTable({
  name: 'capability_run_refusals',
  columns: {
    id: { type: 'text', primaryKey: true },
    run_id: text,
    executor_key: text,
    capability: text,
    settings_revision: integer,
    policy_revision: integer,
    source_call_id: text,
    created_at: timestamp
  },
  unique: [['run_id', 'executor_key', 'capability']]
});

export const capabilityPermissionDecisionsTable = defineTable({
  name: 'capability_permission_decisions',
  columns: {
    run_id: text,
    call_id: text,
    principal_id: text,
    request_digest: text,
    offer_digest: text,
    task_only: { type: 'boolean' },
    authorization_id: text,
    revision: integer,
    created_at: timestamp
  },
  unique: [['run_id', 'call_id']]
});

export const capabilityTaskDelegationsTable = defineTable({
  name: 'capability_task_delegations',
  columns: {
    id: { type: 'text', primaryKey: true },
    run_id: text,
    executor_key: text,
    capability: text,
    scope: { type: 'json' },
    settings_revision: integer,
    policy_revision: integer,
    source_call_id: text,
    created_at: timestamp,
    resource_key: text
  },
  unique: [['run_id', 'executor_key', 'capability', 'resource_key']]
});

export const accountCapabilitySettingsTable = defineTable({
  name: 'account_capability_settings',
  columns: {
    owner_id: text,
    executor_key: text,
    capability: text,
    enabled: { type: 'boolean' },
    revision: { type: 'integer' },
    authorization_scope: { type: 'json', nullable: true },
    mode: text,
    migrated_from: { type: 'text', nullable: true },
    updated_at: timestamp
  }
});

export const accountCapabilitySettingEventsTable = defineTable({
  name: 'account_capability_setting_events',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_id: text,
    executor_key: text,
    capability: text,
    enabled: { type: 'boolean' },
    revision: { type: 'integer' },
    authorization_scope: { type: 'json', nullable: true },
    mode: { type: 'text', nullable: true },
    policy_basis: { type: 'json', nullable: true },
    created_at: timestamp
  }
});

export const capabilityAuthorizationRecordsTable = defineTable({
  name: 'capability_authorization_records',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_id: text,
    run_id: text,
    call_id: text,
    capability: text,
    executor_key: text,
    basis: text,
    revision: { type: 'integer' },
    created_at: timestamp
  }
});
