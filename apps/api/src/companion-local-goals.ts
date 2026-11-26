import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SqliteDatabase } from '@keeco/storage';
import type {
  SqliteAccountConnections,
  OutboundCredentialPort,
  AccountConnection
} from '@keeco/identity';
import type { SqliteSessionStore } from '@keeco/session';
import { SqliteBudgetReservations } from '@keeco/quota';
import {
  CompanionResidencyError,
  prepareCompanionGoalMigration,
  companionGoalMigrationDigest,
  type CompanionGoalMigration
} from '@keeco/h2h';
import type { CompanionSettingsStore } from '@keeco/h2h';

type Actor = { tenantId: string; userId: string; ownerId: string };
const receipt = z.object({
  goalId: z.uuidv7(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  sessionId: z.uuidv7(),
  workerAuthority: z.string().min(1).max(200),
  handoffVersion: z.literal(1),
  state: z.enum(['prepared', 'active'])
});

/** Outbox over the original goal owner; the cloud cannot activate before this host seals its goal. */
export class LocalCompanionGoalMigration {
  constructor(
    private readonly deps: {
      db: SqliteDatabase;
      sessions: SqliteSessionStore;
      settings: CompanionSettingsStore;
      links: SqliteAccountConnections;
      credentials: OutboundCredentialPort;
      capture(actor: Actor, sessionId: string): Promise<string>;
      assertIdle(actor: Actor, sessionId: string): Promise<void>;
      fetchImpl?: typeof fetch;
    }
  ) {}

  async initialize() {
    await this.deps.db.migrate('companion-goal-migration', 1, [
      {
        sql: `CREATE TABLE companion_goal_exports (
      goal_id TEXT PRIMARY KEY,account_id TEXT NOT NULL,tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,digest TEXT NOT NULL,manifest TEXT NOT NULL CHECK(json_valid(manifest)),
      target_session_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('sealed','active')),
      updated_at TEXT NOT NULL,next_attempt_at INTEGER NOT NULL DEFAULT 0,last_error TEXT)`
      }
    ]);
    await migrateLocalOwnerTables(this.deps.db, 'companion_goal_exports', [
      { table: 'companion_goal_exports', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
    await this.deps.db.migrate('companion-goal-worker-authority', 1, [
      { sql: 'ALTER TABLE companion_goal_exports ADD COLUMN worker_authority TEXT' }
    ]);
  }

  async list(actor: Actor) {
    return (
      await this.deps.db.query(
        'SELECT goal_id AS goalId,connection_id AS connectionId,target_session_id AS sessionId,state,last_error AS lastError FROM companion_goal_exports WHERE owner_id=?',
        [actor.ownerId]
      )
    ).rows;
  }

  private async target(actor: Actor, id: string): Promise<AccountConnection> {
    const link = (await this.deps.links.list(actor.ownerId)).find(
      (row) => row.id === id && row.state === 'connected'
    );
    if (!link) throw new CompanionResidencyError('companion_cloud_connection_unavailable');
    return link;
  }

  private async request(link: AccountConnection, action: string, body: unknown) {
    const credential = await this.deps.credentials.outboundCredentialOf(link.targetScope);
    if (credential?.kind !== 'ok')
      throw new CompanionResidencyError('companion_cloud_connection_unavailable');
    const origin = new URL(link.baseUrl);
    if (
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      origin.pathname !== '/' ||
      (origin.protocol !== 'https:' &&
        !(origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname))) ||
      new URL(credential.baseUrl).origin !== origin.origin
    )
      throw new CompanionResidencyError('companion_cloud_origin_invalid');
    const response = await (this.deps.fetchImpl ?? fetch)(
      `${origin.origin}/api/v1/device-resources/companion-goals/${action}`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${credential.deviceKey}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(body)
      }
    );
    if (response.status === 413 && action === 'prepare')
      throw new CompanionResidencyError('companion_migration_payload_too_large');
    if (!response.ok) {
      const error = (await response.json().catch(() => null)) as {
        error?: { code?: unknown };
      } | null;
      const code = error?.error?.code;
      throw new CompanionResidencyError(
        typeof code === 'string' && /^companion_[a-z_]+$/.test(code)
          ? code
          : 'companion_cloud_refused'
      );
    }
    const confirmed = receipt.safeParse(await response.json());
    if (!confirmed.success) throw new CompanionResidencyError('companion_worker_receipt_required');
    return confirmed.data;
  }

  async move(
    actor: Actor,
    input: { goalId: string; sessionId: string; connectionId: string; expectedRevision: number }
  ) {
    return this.deps.db.coordinate(`companion-migration:${input.goalId}`, async () => {
      const prior = (
        await this.deps.db.query('SELECT * FROM companion_goal_exports WHERE goal_id=?', [
          input.goalId
        ])
      ).rows[0];
      if (prior) {
        if (
          prior.owner_id !== actor.ownerId ||
          prior.connection_id !== input.connectionId ||
          prior.session_id !== input.sessionId
        )
          throw new CompanionResidencyError('companion_goal_migration_conflict');
        await this.retry(actor, input.goalId);
        return this.list(actor);
      }
      const link = await this.target(actor, input.connectionId);
      const db = this.deps.db;
      const goal = await this.deps.sessions.getGoal(actor, input.sessionId, input.goalId);
      const session = await this.deps.sessions.getSession(actor, input.sessionId);
      if (
        !goal ||
        !session ||
        session.ownerId !== actor.userId ||
        goal.revision !== input.expectedRevision
      )
        throw new CompanionResidencyError('companion_goal_migration_conflict');
      if (
        !(
          await db.query(
            "SELECT 1 FROM session_aliases WHERE source_kind='personal-companion' AND source_id=? AND session_id=? AND tenant_id=?",
            [actor.ownerId, input.sessionId, actor.tenantId]
          )
        ).rows.length
      )
        throw new CompanionResidencyError('companion_goal_not_migratable');
      await this.deps.assertIdle(actor, input.sessionId);
      const settings = await this.deps.settings.read(actor.ownerId);
      if (
        goal.authorization?.companionPolicy?.revision !==
        (settings.executionRevision ?? settings.revision)
      )
        throw new CompanionResidencyError('companion_goal_policy_changed');
      const wakes = Number(
        (
          await db.query(
            "SELECT count(*) AS n FROM session_events WHERE session_id=? AND type='goal.woken' AND json_extract(payload,'$.goalId')=?",
            [input.sessionId, input.goalId]
          )
        ).rows[0]?.n ?? 0
      );
      const manifest = prepareCompanionGoalMigration({
        accountId: link.accountId,
        sourceOwner: { ownerId: actor.ownerId },
        goal,
        settings: settings.settings,
        wakes,
        budget:
          goal.quota?.maxTokens === undefined
            ? null
            : await new SqliteBudgetReservations(db).usage(
                actor.tenantId,
                `goal:${goal.id}:tokens`
              ),
        history: await this.deps.capture(actor, input.sessionId)
      });
      const digest = companionGoalMigrationDigest(manifest);
      const staged = await this.request(link, 'prepare', manifest);
      if (staged.digest !== digest || staged.goalId !== goal.id || staged.state !== 'prepared')
        throw new CompanionResidencyError('companion_goal_migration_conflict');
      // This transaction shares the original admission database. A racing wake either wins
      // before the CAS (and this transfer refuses), or sees a stopped goal and cannot submit.
      const now = new Date().toISOString();
      await db.transaction([
        {
          sql: `UPDATE session_goals SET status='stopped',next_wake=NULL,revision=revision+1,updated_at=?
          WHERE id=? AND session_id=? AND tenant_id=? AND revision=? AND status IN ('active','paused')
          AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE session_id=? AND (status NOT IN ('succeeded','failed','canceled') OR json_extract(barrier,'$.active')=1))
          AND NOT EXISTS(SELECT 1 FROM session_inputs WHERE session_id=? AND kind<>'context' AND status NOT IN ('processed','failed','canceled','rejected','withdrawn'))
          AND NOT EXISTS(SELECT 1 FROM agent_attempts a JOIN agent_runs r ON r.id=a.run_id WHERE r.session_id=session_goals.session_id AND a.status IN ('in-flight','external-unknown'))
          AND NOT EXISTS(SELECT 1 FROM agent_call_correlations a JOIN agent_runs r ON r.id=a.run_id WHERE r.session_id=session_goals.session_id AND (a.dispatch_state NOT IN ('completed','refused','superseded') OR (a.kind='tool' AND a.dispatch_state='completed' AND json_extract(a.receipt,'$.outcome')='cancelled')))
          AND NOT EXISTS(SELECT 1 FROM agent_session_mappings a JOIN agent_runs r ON r.id=a.run_id WHERE r.session_id=session_goals.session_id AND a.released_at IS NULL)
          AND NOT EXISTS(SELECT 1 FROM agent_calls a JOIN agent_runs r ON r.id=a.run_id WHERE r.session_id=session_goals.session_id AND a.status IN ('intended','dispatched','unknown'))
          AND EXISTS(SELECT 1 FROM companion_settings WHERE owner_id=? AND revision=?)
          AND EXISTS(SELECT 1 FROM sessions WHERE id=? AND next_event_seq=? AND next_input_seq=?)`,
          params: [
            Date.now(),
            goal.id,
            input.sessionId,
            actor.tenantId,
            goal.revision,
            input.sessionId,
            input.sessionId,
            actor.ownerId,
            settings.revision,
            input.sessionId,
            session.nextEventSeq,
            session.nextInputSeq
          ],
          expectRows: 1
        },
        {
          sql: "INSERT INTO companion_goal_exports(goal_id,owner_id,tenant_id,session_id,connection_id,digest,manifest,target_session_id,worker_authority,state,updated_at) VALUES(?,?,?,?,?,?,?,?,?, 'sealed',?)",
          params: [
            goal.id,
            actor.ownerId,
            actor.tenantId,
            input.sessionId,
            link.id,
            digest,
            JSON.stringify(manifest),
            staged.sessionId,
            staged.workerAuthority,
            now
          ]
        }
      ]);
      await this.retry(actor, goal.id);
      return this.list(actor);
    });
  }

  private async resume(actor: Actor, goalId: string) {
    const row = (
      await this.deps.db.query(
        'SELECT * FROM companion_goal_exports WHERE goal_id=? AND owner_id=?',
        [goalId, actor.ownerId]
      )
    ).rows[0];
    if (!row) return;
    const manifest = JSON.parse(String(row.manifest)) as CompanionGoalMigration;
    if (row.state === 'sealed')
      await this.deps.sessions.appendEvents(actor, String(row.session_id), [
        {
          eventId: `goal:${goalId}:migrated`,
          type: 'goal.stopped',
          source: {
            kind: 'session',
            id: String(row.session_id),
            eventId: `goal:${goalId}:migrated`
          },
          actor: { type: 'human', id: actor.userId },
          itemId: `goal:${goalId}`,
          payload: { goalId, reason: 'cloud_migration', connectionId: row.connection_id },
          occurredAt: new Date(String(row.updated_at))
        }
      ]);
    const link = await this.target(actor, String(row.connection_id));
    if (manifest.accountId !== link.accountId)
      throw new CompanionResidencyError('companion_cloud_connection_changed');
    const activated = await this.request(link, 'activate', {
      goalId,
      digest: row.digest,
      ...(row.worker_authority == null ? {} : { workerAuthority: row.worker_authority }),
      sealedRevision: manifest.sourceRevision + 1
    });
    if (
      activated.state !== 'active' ||
      activated.goalId !== goalId ||
      (row.worker_authority != null && row.worker_authority !== activated.workerAuthority) ||
      activated.digest !== row.digest ||
      activated.sessionId !== row.target_session_id
    )
      throw new CompanionResidencyError('companion_goal_migration_conflict');
    await this.deps.db.query(
      "UPDATE companion_goal_exports SET state='active',worker_authority=?,last_error=NULL,updated_at=? WHERE goal_id=? AND owner_id=?",
      [activated.workerAuthority, new Date().toISOString(), goalId, actor.ownerId]
    );
  }

  private async retry(actor: Actor, goalId: string) {
    try {
      await this.resume(actor, goalId);
    } catch (error) {
      const code =
        error instanceof CompanionResidencyError ? error.code : 'companion_cloud_unreachable';
      await this.deps.db.query(
        'UPDATE companion_goal_exports SET next_attempt_at=?,last_error=? WHERE goal_id=? AND owner_id=?',
        [Date.now() + 60_000, code, goalId, actor.ownerId]
      );
      throw error;
    }
  }

  async recover(actor: Actor) {
    const rows = (
      await this.deps.db.query(
        "SELECT goal_id FROM companion_goal_exports WHERE owner_id=? AND state='sealed' AND next_attempt_at<=? LIMIT 1",
        [actor.ownerId, Date.now()]
      )
    ).rows;
    for (const row of rows)
      await this.deps.db
        .coordinate(`companion-migration:${row.goal_id}`, () =>
          this.retry(actor, String(row.goal_id))
        )
        .catch(() => undefined);
  }
}

export function registerLocalCompanionGoals(
  app: FastifyInstance,
  service: LocalCompanionGoalMigration
) {
  app.get('/api/v1/personal-companion/cloud-goals', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (!request.localActor?.ownerId) return reply.code(401).send();
    return {
      data: await service.list(request.localActor)
    };
  });
  app.post('/api/v1/personal-companion/cloud-goals', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (!request.localActor?.ownerId) return reply.code(401).send();
    if (request.headers.origin !== new URL(`${request.protocol}://${request.host}`).origin)
      return reply.code(403).send();
    try {
      const input = z
        .strictObject({
          goalId: z.uuidv7(),
          sessionId: z.uuidv7(),
          connectionId: z.uuidv7(),
          expectedRevision: z.number().int().nonnegative()
        })
        .parse(request.body);
      return {
        data: await service.move(request.localActor, input)
      };
    } catch (error) {
      if (error instanceof z.ZodError)
        return reply.code(400).send({ error: { code: 'companion_migration_invalid' } });
      if (error instanceof CompanionResidencyError)
        return reply.code(error.code === 'companion_migration_payload_too_large' ? 413 : 409).send({
          error: {
            code: error.code,
            message: migrationMessage(error.code)
          }
        });
      throw error;
    }
  });
}

function migrationMessage(code: string): string {
  const messages: Record<string, string> = {
    companion_migration_payload_too_large:
      '会话上下文超出迁移大小限制，原目标保留在本机，可继续在本机推进。',
    companion_account_claim_required: '本机与云端账号不同，请先在账号设置中完成认领。',
    companion_cloud_worker_offline: '云端执行器尚未就绪，本地目标没有交出。请稍后重试。',
    companion_cloud_not_authorized: '请先在云端 Kee 设置中开启持续推进，并允许接收其他设备的目标。',
    companion_cloud_tools_exceed_source: '云端委托工具超出本地目标的授权，请先收窄云端工具范围。',
    companion_goal_dependencies_unavailable: '此目标依赖尚未迁移的附件或执行资源，本地目标已保留。',
    companion_worker_receipt_required: '云端未确认指定执行器的接管能力，请更新云端服务后重试。',
    companion_destination_busy: '目标会话正在处理其他工作或由其他服务执行，暂时无法接管。',
    companion_goal_unsettled: '当前任务或工具调用尚未结束，请待结果确认后重试。',
    companion_goal_budget_exhausted: '此目标剩余预算或有效时长不足，无法迁移。',
    companion_goal_policy_changed: '本地分身设置已变化，请重新确认目标授权。',
    companion_cloud_policy_changed: '迁移期间云端授权发生变化，目标已暂停迁移。',
    companion_cloud_connection_unavailable: '云端连接或设备授权不可用，请在账号设置中重新连接。',
    companion_goal_migration_conflict: '目标状态已变化，请刷新后重试。'
  };
  return messages[code] ?? '迁移尚未确认，请保持本机在线并重试。';
}
