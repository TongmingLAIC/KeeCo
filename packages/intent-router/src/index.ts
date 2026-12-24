import { Service, type Context } from '@keeco/cordis';
import type { PluginObject } from '@keeco/plugin-metadata';
import { newEntityId } from '@keeco/ids';
import { readResourceIdentity } from '@keeco/identity';
import { pgProjects, canonicalJson, type SqlProjects } from '@keeco/session';
import {
  intentSuggestionSchema,
  intentResolveSchema,
  type IntentSuggestionInput,
  type IntentResolveInput,
  type IntentCandidate,
  type IntentDestination,
  type IntentSuggestionView
} from '@keeco/contracts';
import type { Pool } from 'pg';

type Actor = { tenantId: string; userId: string };
type Candidate = IntentCandidate & { actor: Actor };
type Row = {
  id: string;
  tenant_id: string;
  user_id: string;
  source_session_id: string;
  source_input_seq: string;
  input: IntentSuggestionInput;
  candidates: Candidate[];
  selection: IntentResolveInput | null;
  destination: IntentDestination | null;
  expires_at: Date;
};
export class IntentRouterError extends Error {
  constructor(readonly code: 'denied' | 'expired' | 'conflict' | 'invalid') {
    super(`intent_${code}`);
  }
}
export const INTENT_GUIDANCE =
  'Use intent.suggest when the user wants a clickable navigation choice or has not chosen a destination. For an explicit request to create or manage a project/conversation, discover the authorized project.create/session.create and management tools instead. Understand their intended destination, do not infer a company or switch workspace. For an ongoing multi-conversation undertaking suggest a project; for a concrete one-off task suggest a conversation. Search real authorized targets by name or exact ID; ambiguous matches remain choices. Never invent links. This suggestion tool requires a user click; direct management tools execute separately after authorization. Publishing a suggestion does not start work or send a message. Do not redirect ordinary chat or tasks already appropriately in this conversation. Carry only the minimal relevant editable summary; never private history. In a project a new conversation stays in that project unless explicitly requested otherwise. Use new_session with query to find a named project, or projectId for a known real project. If no candidates match ask for clarification, do not silently create a replacement.';

declare module '@keeco/cordis' {
  interface Context {
    intentRouter: IntentRouterService;
  }
}
export class IntentRouterService extends Service {
  private closed = false;
  private readonly projects: SqlProjects;
  constructor(
    ctx: Context,
    private readonly pool: Pool
  ) {
    super(ctx, 'intentRouter');
    this.projects = pgProjects(pool);
    ctx.effect(() => () => {
      this.closed = true;
    });
  }
  private async subjects(actor: Actor): Promise<Actor[]> {
    if (this.closed) throw new IntentRouterError('denied');
    const identity = await readResourceIdentity(this.pool, {
      user: { id: actor.userId, tenantId: actor.tenantId }
    });
    if (!identity) throw new IntentRouterError('denied');
    return identity.members.map((m) => ({ tenantId: m.tenant_id, userId: m.id }));
  }
  private async source(actor: Actor, sessionId: string, sourceInputSeq?: number) {
    const subjects = await this.subjects(actor);
    const r = await this.pool.query<{ project_id: string | null; source_seq: string }>(
      `SELECT ps.project_id, COALESCE($4::bigint,s.next_input_seq-1)::text AS source_seq FROM sessions s
       JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
       LEFT JOIN project_sessions ps ON ps.session_id=s.id AND ps.tenant_id=s.tenant_id
       WHERE s.id=$1 AND s.tenant_id=$2 AND s.lifecycle='open'
         AND m.principal_type='human' AND m.principal_id=$3 AND m.status='active' AND m.role IN ('owner','editor')
         AND (m.history_grant OR COALESCE(m.history_from_input_seq,s.next_input_seq)<=COALESCE($4::bigint,s.next_input_seq-1))`,
      [sessionId, actor.tenantId, actor.userId, sourceInputSeq ?? null]
    );
    if (!r.rows[0]) throw new IntentRouterError('denied');
    return {
      subjects,
      projectId: r.rows[0].project_id,
      sourceInputSeq: Number(r.rows[0].source_seq)
    };
  }
  private async sessionCandidate(actor: Actor, id: string): Promise<Candidate | null> {
    const r = await this.pool.query<{ id: string; title: string; shared: boolean }>(
      `SELECT s.id,s.title,EXISTS(SELECT 1 FROM session_memberships o WHERE o.session_id=s.id AND o.status='active'
        AND (o.principal_type<>'human' OR o.principal_id<>$3)) AS shared
       FROM sessions s JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
       WHERE s.id=$1 AND s.tenant_id=$2 AND s.lifecycle='open'
       AND m.principal_type='human' AND m.principal_id=$3 AND m.status='active' AND m.role IN ('owner','editor')`,
      [id, actor.tenantId, actor.userId]
    );
    const row = r.rows[0];
    return row
      ? { kind: 'open_session', title: row.title, id: row.id, shared: row.shared, actor }
      : null;
  }
  private async validateCandidate(actor: Actor, candidate: Candidate, subjects: Actor[]) {
    if (
      !subjects.some(
        (s) => s.tenantId === candidate.actor.tenantId && s.userId === candidate.actor.userId
      )
    )
      throw new IntentRouterError('denied');
    if (candidate.kind === 'open_session') {
      const current = candidate.id
        ? await this.sessionCandidate(candidate.actor, candidate.id)
        : null;
      if (!current || current.shared !== candidate.shared) throw new IntentRouterError('denied');
    } else if (candidate.kind === 'open_project' || candidate.projectId) {
      try {
        const project = await this.projects.get(
          candidate.actor,
          candidate.projectId ?? candidate.id!
        );
        if (project.lifecycle !== 'active') throw new IntentRouterError('denied');
      } catch {
        throw new IntentRouterError('denied');
      }
    } else if (
      candidate.actor.userId !== actor.userId ||
      candidate.actor.tenantId !== actor.tenantId
    ) {
      throw new IntentRouterError('denied');
    }
  }
  private view(row: Row): IntentSuggestionView {
    return {
      id: row.id,
      sourceSessionId: row.source_session_id,
      kind: row.input.kind,
      summary: row.input.summary,
      name: row.input.projectName,
      description: row.input.description,
      candidates: row.candidates.map(({ actor: _actor, ...candidate }) => candidate),
      expiresAt: row.expires_at.toISOString(),
      status: row.destination ? 'resolved' : row.selection ? 'chosen' : 'suggested',
      ...(row.destination ? { destination: row.destination } : {}),
      ...(row.selection ? { selection: row.selection } : {})
    };
  }
  async suggest(
    actor: Actor,
    sessionId: string,
    callId: string,
    raw: unknown,
    sourceInputSeq?: number
  ): Promise<IntentSuggestionView> {
    const input = intentSuggestionSchema.parse(raw);
    const source = await this.source(actor, sessionId, sourceInputSeq);
    const existing = await this.pool.query<Row>(
      'SELECT * FROM intent_suggestions WHERE tenant_id=$1 AND source_session_id=$2 AND source_call_id=$3',
      [actor.tenantId, sessionId, callId]
    );
    if (existing.rows[0]) {
      if (
        existing.rows[0].user_id !== actor.userId ||
        canonicalJson(existing.rows[0].input) !== canonicalJson(input)
      )
        throw new IntentRouterError('conflict');
      return this.view(existing.rows[0]);
    }
    let candidates: Candidate[] = [];
    if (input.kind === 'new_project') {
      if (!input.projectName) throw new IntentRouterError('invalid');
      candidates = [{ kind: input.kind, title: input.projectName, shared: false, actor }];
    } else if (
      input.kind === 'open_project' ||
      (input.kind === 'new_session' &&
        (input.query || input.projectId || (!input.outsideProject && source.projectId)))
    ) {
      const id =
        input.kind === 'open_project'
          ? input.targetId
          : (input.projectId ??
            (!input.query && !input.outsideProject ? source.projectId : undefined));
      for (const subject of source.subjects) {
        const list = await this.projects.list(subject);
        for (const p of list.projects)
          if (
            p.lifecycle === 'active' &&
            (id
              ? p.id === id
              : p.name.toLocaleLowerCase().includes(input.query.toLocaleLowerCase()))
          ) {
            candidates.push({
              kind: input.kind,
              title: p.name,
              ...(input.kind === 'open_project' ? { id: p.id } : { projectId: p.id }),
              shared: false,
              actor: subject
            });
          }
      }
    } else if (input.kind === 'open_session') {
      const rows = await this.pool.query<{ id: string; tenant_id: string; principal_id: string }>(
        `SELECT s.id,s.tenant_id,m.principal_id FROM sessions s
         JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
         JOIN jsonb_to_recordset($1::jsonb) AS a("tenantId" text,"userId" text) ON a."tenantId"=m.tenant_id AND a."userId"=m.principal_id
         WHERE m.principal_type='human' AND m.status='active' AND m.role IN ('owner','editor') AND s.lifecycle='open' AND s.id<>$2
         AND ($3::text IS NULL OR s.id=$3) AND ($3::text IS NOT NULL OR strpos(lower(s.title),lower($4))>0)
         ORDER BY s.updated_at DESC,s.id LIMIT 10`,
        [JSON.stringify(source.subjects), sessionId, input.targetId ?? null, input.query]
      );
      for (const r of rows.rows) {
        const candidate = await this.sessionCandidate(
          { tenantId: r.tenant_id, userId: r.principal_id },
          r.id
        );
        if (candidate) candidates.push(candidate);
      }
    } else candidates = [{ kind: 'new_session', title: '新对话', shared: false, actor }];
    candidates = candidates.slice(0, 10);
    const inserted = await this.pool.query<Row>(
      `INSERT INTO intent_suggestions(id,tenant_id,user_id,source_session_id,source_call_id,source_input_seq,input,candidates,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '30 minutes')
       ON CONFLICT(tenant_id,source_session_id,source_call_id) DO UPDATE SET source_call_id=EXCLUDED.source_call_id RETURNING *`,
      [
        newEntityId(),
        actor.tenantId,
        actor.userId,
        sessionId,
        callId,
        source.sourceInputSeq,
        input,
        JSON.stringify(candidates)
      ]
    );
    const row = inserted.rows[0]!;
    if (row.user_id !== actor.userId || canonicalJson(row.input) !== canonicalJson(input))
      throw new IntentRouterError('conflict');
    return this.view(row);
  }
  private async read(actor: Actor, id: string): Promise<Row> {
    const r = await this.pool.query<Row>(
      'SELECT * FROM intent_suggestions WHERE id=$1 AND tenant_id=$2 AND user_id=$3',
      [id, actor.tenantId, actor.userId]
    );
    const row = r.rows[0];
    if (!row) throw new IntentRouterError('denied');
    await this.source(actor, row.source_session_id, Number(row.source_input_seq));
    return row;
  }
  async get(actor: Actor, id: string): Promise<IntentSuggestionView> {
    return this.view(await this.read(actor, id));
  }
  /** Human HTTP action only. Never exposed as a model tool. */
  async resolve(actor: Actor, id: string, raw: unknown): Promise<IntentDestination> {
    const input = intentResolveSchema.parse(raw);
    const row = await this.read(actor, id);
    const candidate = row.candidates[input.candidate];
    if (!candidate) throw new IntentRouterError('invalid');
    await this.validateCandidate(actor, candidate, await this.subjects(actor));
    if (candidate.shared && input.summary) throw new IntentRouterError('invalid');
    if (row.selection && canonicalJson(row.selection) !== canonicalJson(input))
      throw new IntentRouterError('conflict');
    if (row.destination) {
      if (row.destination.kind === 'project' && row.destination.id) {
        try {
          const project = await this.projects.get(candidate.actor, row.destination.id);
          if (project.lifecycle !== 'active') throw new Error();
        } catch {
          throw new IntentRouterError('denied');
        }
      }
      return row.destination;
    }
    if (!row.selection && row.expires_at.getTime() <= Date.now())
      throw new IntentRouterError('expired');
    const claimed = await this.pool.query<Row>(
      `UPDATE intent_suggestions SET selection=$2 WHERE id=$1 AND (selection=$2::jsonb OR (selection IS NULL AND expires_at>now())) RETURNING *`,
      [id, input]
    );
    if (!claimed.rows[0]) throw new IntentRouterError('conflict');
    // Business owner deduplication survives a crash between its commit and this receipt.
    let destination: IntentDestination;
    if (candidate.kind === 'new_project') {
      const name = input.name ?? row.input.projectName;
      if (!name) throw new IntentRouterError('invalid');
      const p = await this.projects.create(candidate.actor, {
        name,
        description: input.description ?? row.input.description,
        commandKey: `intent:${id}`
      });
      destination = { kind: 'project', id: p.id, summary: '' };
    } else if (candidate.kind === 'open_project')
      destination = { kind: 'project', id: candidate.id!, summary: '' };
    else if (candidate.kind === 'open_session')
      destination = {
        kind: 'session',
        id: candidate.id!,
        summary: candidate.shared ? '' : input.summary
      };
    else
      destination = {
        kind: 'session_draft',
        ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
        summary: input.summary
      };
    await this.pool.query(
      'UPDATE intent_suggestions SET destination=$2 WHERE id=$1 AND destination IS NULL',
      [id, destination]
    );
    return destination;
  }
}
export function createIntentRouterPlugin(pool: Pool): PluginObject {
  return {
    name: '@keeco/intent-router',
    apply(ctx) {
      new IntentRouterService(ctx, pool);
    },
    session: {
      capabilities: ['intent.suggest'],
      plugin: {
        name: 'intent-router-session',
        inject: ['sessionCapabilities'],
        apply(ctx) {
          const host = ctx.get('sessionCapabilities') as {
            register(ctx: Context, ids: readonly string[]): void;
          };
          host.register(ctx, ['intent.suggest']);
        }
      }
    }
  };
}
