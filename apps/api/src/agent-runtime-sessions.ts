import type { BoundSessionEntry } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { AgentPlatformError, type AgentLifecycleService } from '@keeco/agent-platform';
import { runSubmitSchema } from '@keeco/contracts';
import {
  AgentRunService,
  type ExecutionPublicationService,
  type RunRecord,
  type RunStore,
  type SubmissionResolver
} from '@keeco/agent-runtime';
import type { Pool, QueryResultRow } from 'pg';
import { z } from 'zod';

/**
 * Production runtime-session adapter for the legacy launch/trigger surface.
 * A runtime session pins the installed publication one launch resolved and
 * carries the runtime/conversation identities the frozen frontend replays in
 * the manual trigger body. Sessions authorize; the native Run ledger remains
 * the only execution authority — a session row never reports success by itself.
 */

export const RUNTIME_SESSION_TTL_MS = 30 * 60 * 1000;

export interface RuntimeSessionRecord {
  id: string;
  tenantId: string;
  ownerUserId: string;
  installationId: string;
  agentId: string;
  runtimeRevisionId: string;
  runtimeRevisionDigest: string;
  agentPlanDigest: string;
  conversationId: string;
  triggerId: string;
  triggerKind: 'conversation' | 'http' | 'manual';
  status: 'active' | 'closed';
  createdAt: Date;
  expiresAt: Date;
}

function sessionOf(row: QueryResultRow): RuntimeSessionRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    ownerUserId: String(row['owner_user_id']),
    installationId: String(row['installation_id']),
    agentId: String(row['agent_id']),
    runtimeRevisionId: String(row['runtime_revision_id']),
    runtimeRevisionDigest: String(row['runtime_revision_digest']),
    agentPlanDigest: String(row['agent_plan_digest']),
    conversationId: String(row['conversation_id']),
    triggerId: String(row['trigger_id']),
    triggerKind: String(row['trigger_kind']) as RuntimeSessionRecord['triggerKind'],
    status: String(row['status']) as RuntimeSessionRecord['status'],
    createdAt: new Date(String(row['created_at'])),
    expiresAt: new Date(String(row['expires_at']))
  };
}

export function sessionUsable(session: RuntimeSessionRecord, now = new Date()): boolean {
  return session.status === 'active' && session.expiresAt.getTime() > now.getTime();
}

export class AgentRuntimeSessionStore {
  constructor(private readonly pool: Pool) {}

  async create(input: {
    actor: { tenantId: string; userId: string };
    installationId: string;
    agentId: string;
    runtimeRevisionId: string;
    runtimeRevisionDigest: string;
    agentPlanDigest: string;
  }): Promise<RuntimeSessionRecord> {
    const now = new Date();
    const row = (
      await this.pool.query<QueryResultRow>(
        `INSERT INTO agent_runtime_sessions
           (id,tenant_id,owner_user_id,installation_id,agent_id,runtime_revision_id,
            runtime_revision_digest,agent_plan_digest,execution_mode,conversation_id,
            trigger_id,trigger_kind,status,created_at,expires_at,last_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'platform',$9,$10,'manual','active',$11,$12,$11)
         RETURNING *`,
        [
          newEntityId(),
          input.actor.tenantId,
          input.actor.userId,
          input.installationId,
          input.agentId,
          input.runtimeRevisionId,
          input.runtimeRevisionDigest,
          input.agentPlanDigest,
          newEntityId(),
          newEntityId(),
          now,
          new Date(now.getTime() + RUNTIME_SESSION_TTL_MS)
        ]
      )
    ).rows[0]!;
    return sessionOf(row);
  }

  async get(
    actor: { tenantId: string; userId: string },
    sessionId: string
  ): Promise<RuntimeSessionRecord | null> {
    const row = (
      await this.pool.query<QueryResultRow>(
        `SELECT * FROM agent_runtime_sessions
          WHERE id=$1 AND tenant_id=$2 AND owner_user_id=$3`,
        [sessionId, actor.tenantId, actor.userId]
      )
    ).rows[0];
    return row ? sessionOf(row) : null;
  }

  async touch(sessionId: string): Promise<void> {
    await this.pool.query(
      'UPDATE agent_runtime_sessions SET last_seen_at=now() WHERE id=$1 AND status=$2',
      [sessionId, 'active']
    );
  }
}

export type LaunchResult =
  | { ok: true; view: Record<string, unknown> }
  | { ok: false; status: number; code: string; message: string };

/** Legacy `/api/self/v1/agent-center/agents/launch`: durable session + launch wire. */
export async function launchAgentRuntimeSession(
  store: AgentRuntimeSessionStore,
  lifecycle: AgentLifecycleService,
  actor: { tenantId: string; userId: string },
  agentId: string
): Promise<LaunchResult> {
  let installed;
  try {
    installed = await lifecycle.resolveInstalledConfig({
      tenantId: actor.tenantId,
      personalUseBy: actor.userId,
      agentId,
      allowGraph: true
    });
  } catch (error) {
    if (error instanceof AgentPlatformError)
      return { ok: false, status: 409, code: error.code, message: error.message };
    throw error;
  }
  const session = await store.create({
    actor,
    installationId: installed.installation.id,
    agentId: installed.installation.agentId,
    runtimeRevisionId: installed.revision.id,
    runtimeRevisionDigest: installed.revision.revisionDigest,
    agentPlanDigest: installed.revision.behaviorDigest
  });
  return {
    ok: true,
    view: {
      requestId: newEntityId(),
      agentId: installed.installation.agentId,
      installationId: installed.installation.id,
      targetId: installed.installation.id,
      targetKind: 'installation',
      launchMode: 'internal_route',
      targetUrl: '/agent-runtime',
      routePath: '/agent-runtime',
      context: {
        targetKind: 'installation',
        installationId: installed.installation.id,
        agentId: installed.installation.agentId,
        environmentId: '',
        deploymentRevisionId: installed.release.id,
        deploymentRevisionDigest: installed.release.releaseDigest,
        runtimeRevisionId: installed.revision.id,
        runtimeRevisionDigest: installed.revision.revisionDigest,
        executionMode: 'platform',
        runtimeSessionId: session.id,
        conversationId: session.conversationId,
        triggerId: session.triggerId,
        triggerKind: 'manual'
      },
      status: 'ready'
    }
  };
}

export const triggerBodySchema = z.strictObject({
  runtimeSessionId: z.string().min(1).max(120),
  triggerId: z.string().min(1).max(120),
  kind: z.enum(['conversation', 'http', 'manual']),
  requestKey: z.string().min(1).max(120),
  payload: z.unknown(),
  pluginIds: z.array(z.string().min(1).max(200)).max(32).optional(),
  /**
   * Cordis-native publication selection (additive, node-only caller field):
   * pin a historical publication to reproduce/rollback; omitted binds the
   * latest approved derived publication when one exists, else resolves fresh.
   */
  publicationId: z.string().min(1).max(64).optional()
});
export type TriggerBody = z.infer<typeof triggerBodySchema>;

const promptFromPayload = (payload: unknown): string => {
  if (typeof payload === 'string') return payload;
  if (typeof payload === 'number' || typeof payload === 'boolean') return String(payload);
  if (Array.isArray(payload))
    return payload
      .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
      .join('\n');
  if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    // 'question' is the dominant conversational key across the frozen
    // frontend (PlatformAgentRuntime, nativeAgentRuntime); action payloads
    // (e.g. open_workspace) carry no message key and fall through to the
    // faithful JSON rendering below.
    for (const key of ['question', 'prompt', 'input', 'message', 'text', 'query']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim() !== '') return value;
    }
  }
  return JSON.stringify(payload ?? null);
};

export type TriggerResult =
  { ok: true; executionId: string } | { ok: false; status: number; code: string; message: string };

/**
 * US11 native-execution entry projection (migration map §2): bind the
 * triggered Run into the unified Session for the runtime conversation —
 * root when the mainline slot is free, child of the live root otherwise.
 * The runtime session stays the admission credential; the unified Session
 * carries the product identity. Implemented over the session stores by the
 * composition root (`native-execution-session.ts`).
 */
export interface NativeExecutionSessionProjection {
  projectTriggeredRun(input: {
    run: RunRecord;
    conversationId: string;
    ownerUserId: string;
    prompt: string;
  }): Promise<void>;
}

export class AgentRuntimeTrigger {
  constructor(
    private readonly options: {
      pool: Pool;
      sessionEntry?: () => BoundSessionEntry | null;
      store: AgentRuntimeSessionStore;
      ledger: RunStore;
      runs: AgentRunService;
      resolver: SubmissionResolver;
      lifecycle: AgentLifecycleService;
      workspaceId: string;
      /**
       * Cordis-native publication derivation service; when composed, triggers
       * default to the latest approved derived publication (revalidated, never
       * blindly inherited) and may pin one explicitly for reproduce/rollback.
       */
      publications?: ExecutionPublicationService | null;
      onAdmitted?: () => void;
      /**
       * Second pump kick once the accepted Run is fully projected (routing
       * decided, session binding committed). The submit-time onAdmitted kick
       * races this request's own routeRun/project transactions — both take
       * the run row lock, and a claim pass landing inside that window SKIP
       * LOCKEDs the row and finds nothing, deferring dispatch to the lease
       * tick (60s at defaults). Kicking again with no lock outstanding
       * closes that window; the kick itself is single-flight idempotent.
       */
      onProjected?: () => void;
      /**
       * US11 unified-Session projection for the triggered Run (bindRun
       * root/child). Absent keeps the legacy trigger behavior — composed by
       * the composition root whenever the unified session surface exists.
       */
      sessionProjection?: NativeExecutionSessionProjection | null;
      /**
       * B08 single-loop routing after a durable accept: the
       * run's sealed composition decides — 'bridge' → the orchestrator's DSH
       * loop, 'legacy' → explicitly-marked legacy identity only, 'unrouted' →
       * refused or awaiting a matching execution owner. Absent = always
       * legacy. A trigger surface is an entry like every other: the durable
       * accept alone is not a routing decision.
       */
      routeRun?: (run: {
        readonly id: string;
        readonly tenantId: string;
      }) => Promise<'bridge' | 'legacy' | 'unrouted'>;
    }
  ) {}

  async openConversation(actor: { tenantId: string; userId: string }, runtimeSessionId: string) {
    const session = await this.options.store.get(actor, runtimeSessionId);
    if (!session || !sessionUsable(session)) throw new Error('runtime_session_unavailable');
    const installed = await this.options.lifecycle.resolveInstalledConfig({
      tenantId: actor.tenantId,
      personalUseBy: actor.userId,
      agentId: session.agentId,
      allowGraph: true
    });
    if (installed.installation.id !== session.installationId)
      throw new Error('installation_changed');
    const entry = this.options.sessionEntry?.();
    if (!entry) throw new Error('session_entry_unavailable');
    const sessionId = await entry.open({
      tenantId: actor.tenantId,
      workspaceId: this.options.workspaceId,
      sourceId: session.conversationId,
      ownerUserId: actor.userId,
      title: '智能体会话'
    });
    return { sessionId, agentId: session.agentId };
  }

  private keyOf(sessionId: string, requestKey: string): string {
    return `agent-execution:${sessionId}:${requestKey}`;
  }

  /**
   * US11: bind the durably admitted Run into the unified Session for the
   * runtime conversation. Throws on failure (same discipline as `record`) —
   * the run stays durable and the same requestKey replays idempotently into
   * both projections.
   */
  private async project(
    run: RunRecord,
    session: RuntimeSessionRecord,
    ownerUserId: string,
    prompt: string
  ): Promise<void> {
    if (run.input.sessionContext?.sessionId) return;
    await this.options.sessionProjection?.projectTriggeredRun({
      run,
      conversationId: session.conversationId,
      ownerUserId,
      prompt
    });
  }

  private async record(input: {
    run: RunRecord;
    session: RuntimeSessionRecord;
    triggerId: string;
    triggerKind: string;
    ownerUserId: string;
  }): Promise<string> {
    const { run, session, ownerUserId } = input;
    const agent = run.binding?.agent;
    if (!agent) throw new Error('Manual execution Run has no agent binding');
    const id = newEntityId();
    await this.options.pool.query(
      `INSERT INTO agent_executions
         (id,tenant_id,agent_id,runtime_revision_id,runtime_revision_digest,agent_plan_digest,
          trigger_id,trigger_kind,created_by,native_run_id,runtime_session_id,conversation_id,
          workspace_id,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14)
       ON CONFLICT (native_run_id) WHERE native_run_id IS NOT NULL DO NOTHING`,
      [
        id,
        run.tenantId,
        agent.agentId,
        agent.revisionId,
        agent.revisionDigest,
        agent.behaviorDigest,
        input.triggerId,
        input.triggerKind,
        ownerUserId,
        run.id,
        session.id,
        session.conversationId,
        run.workspaceId,
        run.createdAt
      ]
    );
    const found = await this.options.pool.query<{
      id: string;
      tenant_id: string;
      created_by: string;
      native_run_id: string;
      runtime_session_id: string;
    }>(
      `SELECT id,tenant_id,created_by,native_run_id,runtime_session_id
         FROM agent_executions WHERE native_run_id=$1`,
      [run.id]
    );
    const recorded = found.rows[0];
    if (
      found.rowCount !== 1 ||
      !recorded ||
      recorded.tenant_id !== run.tenantId ||
      recorded.created_by !== ownerUserId ||
      recorded.native_run_id !== run.id ||
      recorded.runtime_session_id !== session.id
    )
      throw new Error('Manual execution identity conflict');
    return recorded.id;
  }

  async trigger(
    actor: {
      tenantId: string;
      userId: string;
      accountAuthentication?: import('@keeco/agent-runtime').ExecutionPrincipal['accountAuthentication'];
    },
    rawBody: unknown,
    mayAdmit?: (agent: { agentId: string; releaseId: string }) => Promise<boolean>
  ): Promise<TriggerResult> {
    const parsed = triggerBodySchema.safeParse(rawBody);
    if (!parsed.success)
      return {
        ok: false,
        status: 400,
        code: 'invalid_request',
        message: 'Trigger body is invalid.'
      };
    const body = parsed.data;
    const session = await this.options.store.get(actor, body.runtimeSessionId);
    if (!session)
      return {
        ok: false,
        status: 404,
        code: 'runtime_session_not_found',
        message: 'Runtime session not found.'
      };
    if (!sessionUsable(session))
      return {
        ok: false,
        status: 410,
        code: 'runtime_session_expired',
        message: 'Runtime session is expired or closed; launch again.'
      };
    await this.options.store.touch(session.id);
    let installed;
    try {
      installed = await this.options.lifecycle.resolveInstalledConfig({
        tenantId: actor.tenantId,
        personalUseBy: actor.userId,
        agentId: session.agentId,
        allowGraph: Boolean(this.options.sessionEntry)
      });
    } catch (error) {
      if (error instanceof AgentPlatformError)
        return { ok: false, status: 409, code: error.code, message: error.message };
      throw error;
    }
    // Keep the installed application identity. New tasks resolve its current
    // publication; admitted tasks retain their sealed execution binding.
    if (installed.installation.id !== session.installationId)
      return {
        ok: false,
        status: 409,
        code: 'runtime_session_stale',
        message: 'The installed publication changed after this session; launch again.'
      };
    const principal = {
      ...(actor.accountAuthentication
        ? { accountAuthentication: actor.accountAuthentication }
        : {}),
      tenantId: actor.tenantId,
      workspaceId: this.options.workspaceId,
      subject: { kind: 'user' as const, id: actor.userId },
      source:
        actor.accountAuthentication?.kind === 'device-resource'
          ? ('http-device' as const)
          : ('http-session' as const),
      delegatedBy: null
    };
    const prompt = promptFromPayload(body.payload);
    const submission = runSubmitSchema.safeParse({
      idempotencyKey: this.keyOf(session.id, body.requestKey),
      prompt,
      approvalMode: 'on_demand'
    });
    if (!submission.success)
      return {
        ok: false,
        status: 400,
        code: 'execution_input_invalid',
        message: 'Trigger payload does not produce a valid execution input.'
      };
    // Idempotent replay: the same session + requestKey resolves the same Run.
    const existing = await this.options.ledger.getRunByIdempotency(
      principal,
      submission.data.idempotencyKey
    );
    if (existing) {
      if (
        existing.binding?.agent?.installationId !== session.installationId ||
        existing.input.principal?.subject.id !== actor.userId ||
        existing.idempotencyDigest !== AgentRunService.digest(submission.data, principal)
      )
        return {
          ok: false,
          status: 409,
          code: 'execution_conflict',
          message: 'Idempotency key resolves to a different execution.'
        };
      // Replay also (re)projects: a first attempt may have failed between
      // the durable accept and the session binding.
      await this.options.routeRun?.({ id: existing.id, tenantId: existing.tenantId });
      await this.project(existing, session, actor.userId, prompt);
      this.options.onProjected?.();
      return {
        ok: true,
        executionId: await this.record({
          run: existing,
          session,
          triggerId: body.triggerId,
          triggerKind: body.kind,
          ownerUserId: actor.userId
        })
      };
    }
    // Cordis-native publication binding: a pinned publication (reproduce)
    // or the latest approved derived publication becomes the sealed closure
    // this trigger inherits; the resolver REVALIDATES it against current
    // authority, so a revoked/moved pin refuses instead of silently drifting.
    const selection = this.options.publications
      ? await this.options.publications.resolveForTrigger({
          tenantId: actor.tenantId,
          agentId: session.agentId,
          installationId: session.installationId,
          publicationId: body.publicationId
        })
      : { ok: true as const, publication: null };
    if (!selection.ok)
      return {
        ok: false,
        status: selection.status,
        code: selection.code,
        message: selection.message
      };
    const publication = selection.publication;
    const resolved = publication
      ? await this.options.resolver.resolveForSubmission({
          submission: submission.data,
          principal,
          scope: { tenantId: principal.tenantId, workspaceId: principal.workspaceId },
          agent: {
            agentId: publication.binding.agent!.agentId,
            installationId: publication.binding.agent!.installationId
          },
          existing: publication.binding
        })
      : await this.options.resolver.resolveForSubmission({
          submission: submission.data,
          principal,
          scope: { tenantId: principal.tenantId, workspaceId: principal.workspaceId },
          agent: { agentId: session.agentId, installationId: session.installationId },
          existing: null
        });
    if (!resolved.ok) {
      if (resolved.reason === 'missing_service' || resolved.reason === 'unknown_capability')
        return {
          ok: false,
          status: 503,
          code: 'execution_authority_unavailable',
          message: 'Execution authority is unavailable on this executor.'
        };
      return {
        ok: false,
        status: 409,
        code: resolved.reason,
        message: 'Execution admission refused.'
      };
    }
    const binding = resolved.binding;
    if (mayAdmit && (!binding.agent || !(await mayAdmit(binding.agent))))
      return {
        ok: false,
        status: 403,
        code: 'resource_not_authorized',
        message: '此智能体已不可用或未获授权。'
      };
    // Plugin selections are verified against the frozen publication; the
    // sealed closure still executes (a selection is not a permission change).
    if (body.pluginIds && body.pluginIds.length > 0) {
      const bound = new Set(
        binding.tools.map((tool) => tool.plugin?.installationId).filter(Boolean)
      );
      if (body.pluginIds.some((pluginId) => !bound.has(pluginId)))
        return {
          ok: false,
          status: 409,
          code: 'plugin_not_in_publication',
          message: 'A selected plugin is not part of the installed publication.'
        };
    }
    const entry = this.options.sessionEntry?.();
    if (this.options.sessionEntry && !entry)
      return {
        ok: false,
        status: 503,
        code: 'session_entry_unavailable',
        message: '会话执行暂不可用，请稍后重试。'
      };
    let sessionRun: RunRecord | undefined;
    if (entry) {
      try {
        sessionRun = await entry.submit({
          sourceId: session.conversationId,
          submission: submission.data,
          binding
        });
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('session_entry_')) throw error;
        return {
          ok: false,
          status: error.message === 'session_entry_pending' ? 503 : 409,
          code: error.message.split(':')[0]!,
          message:
            error.message === 'session_entry_pending'
              ? '输入已保存，正在等待会话执行；请使用同一请求重试。'
              : '本次请求与已保存的会话输入或授权不一致。'
        };
      }
    }
    const admitted = entry
      ? { outcome: 'created' as const, run: sessionRun! }
      : await this.options.runs.submit(submission.data, {
          principal,
          approvalMode: submission.data.approvalMode!,
          agent: binding.agent!,
          existingBinding: binding
        });
    if (admitted.outcome === 'refused') {
      if (admitted.reason === 'missing_service' || admitted.reason === 'unknown_capability')
        return {
          ok: false,
          status: 503,
          code: 'execution_authority_unavailable',
          message: 'Execution authority is unavailable on this executor.'
        };
      return {
        ok: false,
        status: 409,
        code: admitted.reason,
        message: admitted.message
      };
    }
    if (admitted.outcome === 'conflict')
      return {
        ok: false,
        status: 409,
        code: 'execution_conflict',
        message: 'Native execution identity conflict.'
      };
    this.options.onAdmitted?.();
    // B08/R09: route the durably accepted run through the single decision
    // point — the trigger entry must not silently assume the legacy loop.
    if (this.options.routeRun)
      await this.options.routeRun({ id: admitted.run.id, tenantId: admitted.run.tenantId });
    // US11: project the admitted Run into the unified Session (bindRun
    // root/child) before the legacy identity projection.
    await this.project(admitted.run, session, actor.userId, prompt);
    // Close the submit-kick race above: by now routing and projection have
    // committed and released the run row lock, so this pass can actually
    // claim the run instead of SKIP LOCKED-ing past it.
    this.options.onProjected?.();
    return {
      ok: true,
      executionId: await this.record({
        run: admitted.run,
        session,
        triggerId: body.triggerId,
        triggerKind: body.kind,
        ownerUserId: actor.userId
      })
    };
  }
}
