import {
  postgresEngine,
  StorageEngineError,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { readResourceIdentity, type AccountAuthentication } from '@keeco/identity';
import type { Pool, PoolClient } from 'pg';
import type { MemoryScopeRef } from '@keeco/contracts';
import { memoryWriteToolSchema } from '@keeco/plugins/composition/libraries/memory-write';
import {
  CallGate,
  CoreMemory,
  CoreMemoryError,
  openLinkeeMem,
  type CoreMemoryPort,
  type MemoryScopeAccess,
  type ResourceMemoryRequest
} from '@keeco/memory';
import {
  SqlMemoryScopeAuthority,
  type MemoryIdentityPort,
  type ScopedMemoryActor
} from './scoped-memory-authority.js';
import {
  CoreMemoryProvider,
  type MemoryAuthorityPolicy,
  type MemoryDestination
} from './memory-provider.js';

export {
  CoreMemoryProvider,
  type MemoryAuthorityPolicy,
  type MemoryDestination
} from './memory-provider.js';

type Executor = Pick<StorageTransaction, 'query'>;

/** The identity package's PostgreSQL reads, issued through `on`; with a hold they take its row locks. */
const identityOver = (on: Executor) =>
  ({
    query: async (sql: string, params: readonly (string | number | null)[] = []) => {
      const { rows } = await on.query(sql, params);
      return { rows, rowCount: rows.length };
    }
  }) as unknown as PoolClient;

const accountIdentity: MemoryIdentityPort = (tx, actor, hold) =>
  readResourceIdentity(identityOver(tx), actor, hold);

const webCore = (engine: StorageEngine) =>
  openLinkeeMem(
    new CoreMemory(engine, new SqlMemoryScopeAuthority(engine, accountIdentity), new CallGate())
  );

interface RunRow {
  readonly tenantId: string;
  readonly status: string;
  readonly sessionId: string | null;
  readonly input: unknown;
  readonly binding: unknown;
  readonly barrier: unknown;
}

const json = (value: unknown): unknown =>
  typeof value === 'string' ? (JSON.parse(value) as unknown) : (value ?? null);
const at = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (node, key) =>
      node !== null && typeof node === 'object' && !Array.isArray(node)
        ? (node as Record<string, unknown>)[key]
        : undefined,
    value
  );
/** PostgreSQL's `#>>`: the text of a JSON value, null for JSON null or a missing path. */
const text = (value: unknown): string | null =>
  value === undefined || value === null
    ? null
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);
/** PostgreSQL's jsonb equality: object keys in any order, everything else exactly. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.entries(a as Record<string, unknown>);
  const right = b as Record<string, unknown>;
  return (
    left.length === Object.keys(right).length &&
    left.every(([key, value]) => Object.hasOwn(right, key) && sameJson(value, right[key]))
  );
}

/** One Run read by id; with `hold` the row stays as read until the transaction ends. */
async function runRow(on: Executor, runId: string, hold: boolean): Promise<RunRow | null> {
  if (hold)
    try {
      await (on as StorageTransaction).guard([
        { sql: 'SELECT id FROM agent_runs WHERE id = ?', params: [runId], expectRows: 1 }
      ]);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        return null;
      throw error;
    }
  const row = (
    await on.query(
      'SELECT tenant_id, status, session_id, input, binding, barrier FROM agent_runs WHERE id = ?',
      [runId]
    )
  ).rows[0];
  return row
    ? {
        tenantId: String(row['tenant_id']),
        status: String(row['status']),
        sessionId: row['session_id'] == null ? null : String(row['session_id']),
        input: json(row['input']),
        binding: json(row['binding']),
        barrier: json(row['barrier'])
      }
    : null;
}

const DIRECT_SOURCES = ['http-session', 'ws-session'];
const subjectOf = (run: RunRow, request: ResourceMemoryRequest) =>
  run.tenantId === request.tenantId &&
  run.status === 'running' &&
  text(at(run.input, 'principal', 'subject', 'kind')) === 'user' &&
  text(at(run.input, 'principal', 'subject', 'id')) === request.userId;
/** Submitted directly by its user from a Session, neither delegated nor on behalf of another context. */
const direct = (run: RunRow) =>
  DIRECT_SOURCES.includes(text(at(run.input, 'principal', 'source')) ?? '') &&
  text(at(run.input, 'principal', 'delegatedBy')) === null &&
  text(at(run.input, 'context')) === null;
const agentOf = (run: RunRow) => text(at(run.binding, 'agent', 'agentId'));
/** The live, directly submitted Run of the request's exact Session, which alone may write. */
const writableRun = (run: RunRow, request: ResourceMemoryRequest) =>
  subjectOf(run, request) && run.sessionId === request.sessionId && direct(run);
function barrierActive(run: RunRow): boolean {
  const active = text(at(run.barrier, 'active'));
  if (active === null || active === 'false') return false;
  if (active === 'true') return true;
  throw new Error('memory_run_denied');
}

/** The Web host's authority: global, personal, project, team and agent scopes with account proof. */
class WebMemoryPolicy implements MemoryAuthorityPolicy {
  constructor(
    private readonly pool: Pool,
    private readonly engine: StorageEngine
  ) {}

  async destination(
    core: CoreMemoryPort<ScopedMemoryActor>,
    request: ResourceMemoryRequest,
    mode: { readonly write: boolean; readonly inspection: boolean }
  ): Promise<MemoryDestination> {
    const nothing = { actor: { user: { id: request.userId, tenantId: request.tenantId } } };
    if (!mode.write) return this.facts(this.engine, core, request, mode.inspection, false);
    if (!request.runId || request.delegated) return { ...nothing, scopes: [], privateTask: false };
    const run = await runRow(this.engine, request.runId, false);
    if (!run || !writableRun(run, request)) return { ...nothing, scopes: [], privateTask: false };
    const found = await this.facts(this.engine, core, request, false, false);
    return {
      ...found,
      scopes: found.scopes.filter(
        (scope) => scope.writable && (scope.kind !== 'agent' || scope.id === agentOf(run))
      )
    };
  }

  async write<T>(
    request: ResourceMemoryRequest,
    target: {
      actor: ScopedMemoryActor;
      scope: MemoryScopeRef;
      input: Parameters<MemoryAuthorityPolicy['write']>[1]['input'];
    },
    commandId: string,
    write: (check: (tx: StorageTransaction, atomic: boolean) => Promise<void>) => Promise<T>
  ): Promise<T> {
    const ref = request.native;
    if (
      ref &&
      (ref.runId !== request.runId ||
        !ref.callId.startsWith('tool:') ||
        commandId !== 'tool:' + ref.runId + ':' + ref.callId.slice(5))
    )
      throw new Error('memory_write_dispatch_invalid');
    const runs = new PgRunStore(this.pool);
    // Everything the write was dispatched and admitted on is decided, and
    // held, in the transaction that commits it.
    return write(async (tx, atomic) => {
      request.signal?.throwIfAborted();
      if (ref) {
        const dispatch = await runs.readNativeToolDispatchIn(tx, ref);
        const declared = memoryWriteToolSchema.safeParse(dispatch?.arguments);
        // Optimistic locks come from the host snapshot, never from declared model arguments.
        const {
          expectedRevision: _revision,
          expectedRecordId: _record,
          expectedScopeId: _scope,
          ...args
        } = target.input;
        const actual = memoryWriteToolSchema.parse(args);
        if (
          dispatch?.capabilityId !== 'memory.write' ||
          !declared.success ||
          JSON.stringify(declared.data) !== JSON.stringify(actual)
        )
          throw new Error('memory_write_dispatch_invalid');
        if (dispatch.resourceCommit === 'pg-atomic-v1' && !atomic)
          throw new Error('resource_transaction_required');
      }
      await this.confirm(tx, request, target.actor, target.scope);
      if (
        request.runId &&
        request.sessionId &&
        !(await runs.revalidateSessionRunIn(tx, request.runId)).ok
      )
        throw new Error('memory_run_denied');
    });
  }

  /** Inside the write's transaction: everything the write was admitted on still holds. */
  private async confirm(
    tx: StorageTransaction,
    request: ResourceMemoryRequest,
    actor: ScopedMemoryActor,
    scope: MemoryScopeRef
  ) {
    const denied = () =>
      Object.assign(new CoreMemoryError('memory_denied'), {
        message: 'memory_write_destination_denied'
      });
    if (!request.runId || request.delegated) throw denied();
    const run = await runRow(tx, request.runId, true);
    if (!run || !writableRun(run, request) || (scope.kind === 'agent' && scope.id !== agentOf(run)))
      throw denied();
    const facts = await this.facts(tx, null, request, false, true);
    if (
      !sameJson(facts.actor.account ?? null, actor.account ?? null) ||
      !facts.allowed({ ...scope, label: '', writable: true })
    )
      throw denied();
  }

  /**
   * The actor and audience of `request` read through `on`. With `hold`, `on`
   * is the write's transaction: the Run row, the Session and the requester's
   * membership, and the account proof stay as read until it commits.
   */
  private async facts(
    on: Executor,
    core: CoreMemoryPort<ScopedMemoryActor> | null,
    request: ResourceMemoryRequest,
    inspection: boolean,
    hold: boolean
  ): Promise<MemoryDestination & { allowed: (scope: MemoryScopeAccess) => boolean }> {
    request.signal?.throwIfAborted();
    const run = request.runId ? await runRow(on, request.runId, hold) : null;
    const actor = await this.actorFor(on, request, run, hold);
    const scopes = core ? await core.scopeAccess(actor) : [];
    let privateTask = false;
    let teamAudience = true;
    let projectId: string | null = null;
    const agentIds = new Set<string>();
    if (request.sessionId) {
      if (hold)
        await (on as StorageTransaction)
          .guard([
            {
              sql: 'SELECT id FROM sessions WHERE id = ? AND tenant_id = ?',
              params: [request.sessionId, request.tenantId],
              expectRows: 1
            },
            {
              sql: `SELECT id FROM session_memberships WHERE session_id = ? AND principal_type = 'human'
                    AND principal_id = ? AND status = 'active'`,
              params: [request.sessionId, request.userId],
              expectRows: 1
            }
          ])
          .catch((error: unknown) => {
            if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
              throw new Error('memory_destination_denied');
            throw error;
          });
      const session = (
        await on.query(
          `SELECT s.owner_type, s.owner_id, s.lifecycle, t.kind FROM sessions s
             JOIN identity_tenants t ON t.id = s.tenant_id AND t.status = 'active'
             JOIN session_memberships m ON m.session_id = s.id AND m.principal_type = 'human'
              AND m.principal_id = ? AND m.status = 'active'
            WHERE s.id = ? AND s.tenant_id = ?`,
          [request.userId, request.sessionId, request.tenantId]
        )
      ).rows[0];
      if (
        !session ||
        !(session['lifecycle'] === 'open' || (inspection && session['lifecycle'] === 'archived'))
      )
        throw new Error('memory_destination_denied');
      const members = (
        await on.query(
          `SELECT principal_type, principal_id FROM session_memberships
            WHERE session_id = ? AND status = 'active'`,
          [request.sessionId]
        )
      ).rows;
      const ownerOnlyTask =
        session['owner_type'] === 'human' &&
        session['owner_id'] === request.userId &&
        members.every(
          (m) => m['principal_type'] === 'human' && m['principal_id'] === request.userId
        );
      privateTask = ownerOnlyTask;
      if (ownerOnlyTask && !request.delegated) {
        const project = (
          await on.query(
            `SELECT p.id FROM project_sessions ps
               JOIN projects p ON p.id = ps.project_id AND p.tenant_id = ps.tenant_id
              WHERE ps.session_id = ? AND ps.tenant_id = ? AND p.owner_user_id = ?
                AND p.lifecycle = 'active'`,
            [request.sessionId, request.tenantId, request.userId]
          )
        ).rows[0];
        projectId = project ? String(project['id']) : null;
      }
      if (session['kind'] === 'team' || session['kind'] === 'organization') {
        const outsiders = await on.query(
          `SELECT 1 AS outsider FROM session_memberships m WHERE m.session_id = ? AND m.status = 'active'
             AND NOT ((m.principal_type = 'human' AND EXISTS (SELECT 1 FROM identity_users u
               JOIN identity_account_memberships am ON am.user_id = u.id AND am.tenant_id = u.tenant_id AND am.status = 'linked'
               JOIN identity_accounts a ON a.id = am.account_id AND a.status = 'active'
               WHERE u.id = m.principal_id AND u.tenant_id = ? AND u.status = 'active'))
               OR (m.principal_type = 'agent' AND EXISTS (SELECT 1 FROM agents a
               WHERE a.id = m.principal_id AND a.tenant_id = ?)))`,
          [request.sessionId, request.tenantId, request.tenantId]
        );
        teamAudience = outsiders.rows.length === 0;
      }
      for (const member of members)
        if (member['principal_type'] === 'agent') agentIds.add(String(member['principal_id']));
    }
    if (request.runId) {
      if (
        !run ||
        !subjectOf(run, request) ||
        barrierActive(run) ||
        (run.sessionId ?? text(at(run.input, 'sessionContext', 'sessionId'))) !==
          request.sessionId ||
        (request.sessionId &&
          !hold &&
          !(await new PgRunStore(this.pool).revalidateSessionRun(request.runId)).ok)
      )
        throw new Error('memory_run_denied');
      if (!request.sessionId) privateTask = direct(run) && run.sessionId === null;
      const agent = agentOf(run);
      if (agent) agentIds.add(agent);
    }
    const allowed = (scope: MemoryScopeAccess) =>
      !(scope.kind === 'personal' && (!privateTask || request.delegated)) &&
      !(scope.kind === 'project' && scope.id !== projectId) &&
      !(scope.kind === 'team' && (scope.id !== request.tenantId || !teamAudience)) &&
      !(scope.kind === 'agent' && !agentIds.has(scope.id));
    return { actor, scopes: scopes.filter(allowed), privateTask, allowed };
  }

  /** The account proof a directly submitted Run sealed, re-read from the account directory. */
  private async actorFor(
    on: Executor,
    request: ResourceMemoryRequest,
    run: RunRow | null,
    hold: boolean
  ): Promise<ScopedMemoryActor> {
    const user = { id: request.userId, tenantId: request.tenantId };
    if (!run || request.delegated || !subjectOf(run, request) || !direct(run)) return { user };
    const principal = at(run.input, 'principal');
    const sealed = at(run.binding, 'principal');
    const proof = at(principal, 'accountAuthentication');
    if (
      principal === undefined ||
      sealed === undefined ||
      !sameJson(principal, sealed) ||
      run.sessionId !== request.sessionId ||
      !proof
    )
      return { user };
    const source = { account: proof as AccountAuthentication, user };
    if (!(await readResourceIdentity(identityOver(on), source, hold || Boolean(request.native))))
      throw new Error('memory_destination_denied');
    return source;
  }
}

/** The Web host's memory provider over its PostgreSQL pool. */
export class PgCoreMemoryProvider extends CoreMemoryProvider {
  private readonly open: () => CoreMemoryPort<ScopedMemoryActor>;
  constructor(pool: Pool) {
    const engine = postgresEngine(pool);
    super(webCore(engine), new WebMemoryPolicy(pool, engine));
    this.open = () => webCore(engine);
  }
  reopen() {
    return this.core.closed ? this.adopt(this.open()) : this.core;
  }
}
