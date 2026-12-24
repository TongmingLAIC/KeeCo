/**
 * Highlights auto-discovery — two paths into one marking service.
 *
 * Event-driven: authoritative rows only (successful memory writes, decided
 * tool approvals). Nothing is inferred from chat prose; the poller reads the
 * committed tables, so redelivery is idempotent and a crashed consumer
 * resumes from its checkpoint.
 *
 * Semantic: incrementally analyzes new conversation items per session with a
 * model (through the injected analyzer — the unified model gateway in the
 * API). The model only proposes candidates; this module re-verifies source,
 * locator, dedupe and dismissal suppression before anything lands. Model
 * unavailability disables this stream without touching the event streams.
 */

import type { Pool } from 'pg';
import { boundedText } from './bounded-text.js';
import { HighlightsError, itemTextOf, SqlHighlights } from './store.js';

export interface SemanticCandidate {
  type: 'decision' | 'observation';
  title: string;
  /** Must be an exact copy of a span of the referenced message. */
  excerpt: string;
  reason: string;
  itemId: string;
  confirmation: 'human_confirmed' | 'proposed';
  evidence?: { itemId: string; excerpt: string }[] | undefined;
}

export interface HighlightsSemanticAnalyzer {
  analyze(input: {
    sessionId: string;
    modelIdentifier: string;
    actor: { tenantId: string; userId: string };
    messages: { itemId: string; role: 'user' | 'agent'; text: string }[];
  }): Promise<{ candidates: SemanticCandidate[] }>;
}

export interface HighlightsDiscoveryOptions {
  sessionItemVisibleSql(item: string, user: string): string;
  analyzer?: HighlightsSemanticAnalyzer | null;
  /** Poll interval; the loop never overlaps itself. */
  intervalMs?: number;
  /** Max rows per event stream per tick. */
  batchSize?: number;
  /** Max sessions sent to the model per tick (budget control, §8.2.4). */
  semanticBudget?: number;
  logger?: { warn(message: string, detail?: unknown): void };
}

interface Job {
  stream: string;
  source_id: string;
  event_key: string;
  session_id: string | null;
  payload: Record<string, unknown>;
  redacted: boolean;
}
interface ItemRow {
  id: string;
  session_id: string;
  kind: 'user_message' | 'agent_message';
  payload: unknown;
  tenant_id: string;
}
const clip = (text: string, max: number): string => boundedText(text, max);

/** Transactional source outbox, with durable per-event retries. No timestamp watermark. */
export class HighlightsDiscovery {
  private timer: NodeJS.Timeout | null = null;
  private active: Promise<{ ran: boolean }> | null = null;
  private stopped = false;
  constructor(
    private readonly pool: Pool,
    private readonly highlights: SqlHighlights,
    private readonly options: HighlightsDiscoveryOptions
  ) {}
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const schedule = () => {
      if (!this.stopped)
        this.timer = setTimeout(() => {
          void this.tick()
            .catch((error) =>
              this.options.logger?.warn('highlights.discovery_failed', String(error))
            )
            .finally(schedule);
        }, this.options.intervalMs ?? 30_000);
    };
    schedule();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.active;
  }
  tick(): Promise<{ ran: boolean }> {
    if (this.active) return Promise.resolve({ ran: false });
    this.active = this.run().finally(() => {
      this.active = null;
    });
    return this.active;
  }
  async status(sessionId?: string, userId?: string) {
    const rows = await this.pool.query<{ stream: string; status: string; updated_at: Date }>(
      `SELECT stream,
      CASE WHEN bool_or(status='failed') THEN 'failed' WHEN bool_or(status='pending') THEN 'pending' ELSE 'ok' END AS status,
      max(updated_at) updated_at FROM highlight_discovery_jobs j WHERE ($1::text IS NULL OR session_id=$1)
      AND ($2::text IS NULL OR EXISTS(SELECT 1 FROM session_memberships m JOIN sessions s ON s.id=m.session_id WHERE s.lifecycle<>'tombstoned' AND m.session_id=j.session_id AND m.principal_type='human' AND m.principal_id=$2 AND m.status='active')
        OR (j.stream='memory' AND EXISTS(SELECT 1 FROM memory_records r WHERE r.id=j.source_id AND ((r.scope_kind='project' AND EXISTS(SELECT 1 FROM projects p WHERE p.id=r.scope_id AND p.owner_user_id=$2)) OR (r.scope_kind='personal' AND EXISTS(SELECT 1 FROM identity_account_memberships m WHERE m.account_id=r.scope_id AND m.user_id=$2 AND m.status='linked')))))) GROUP BY stream`,
      [sessionId ?? null, userId ?? null]
    );
    const enabled = sessionId
      ? (
          await this.pool.query(
            'SELECT enabled FROM highlight_discovery_preferences WHERE session_id=$1',
            [sessionId]
          )
        ).rows[0]?.enabled !== false
      : true;
    const view = (stream: string) => {
      const r = rows.rows.find((r) => r.stream === stream);
      return {
        status: (stream === 'semantic' && (!this.options.analyzer || !enabled)
          ? 'disabled'
          : (r?.status ?? 'pending')) as 'ok' | 'failed' | 'pending' | 'disabled',
        updatedAt: r?.updated_at.toISOString() ?? null
      };
    };
    return {
      memory: view('memory'),
      approvals: view('approvals'),
      semantic: view('semantic'),
      enabled
    };
  }
  async configure(sessionId: string, enabled: boolean): Promise<void> {
    await this.pool.query(
      `INSERT INTO highlight_discovery_preferences(session_id,enabled) VALUES($1,$2) ON CONFLICT(session_id) DO UPDATE SET enabled=$2,updated_at=now()`,
      [sessionId, enabled]
    );
  }
  async retry(sessionId: string): Promise<void> {
    // Serialize an explicit retry with dispatch. Otherwise a retry clicked while
    // a paid call is in flight could re-arm its crash-safe failure marker.
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const acquired = await client.query(
        `SELECT pg_try_advisory_xact_lock(hashtextextended(current_schema()||':highlight-discovery',0)) AS ok`
      );
      if (!acquired.rows[0]?.ok) throw new HighlightsError('highlight_conflict');
      await client.query(
        `UPDATE highlight_discovery_jobs SET status='pending',next_attempt_at=now(),error_code=NULL
         WHERE session_id=$1 AND status='failed'`,
        [sessionId]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    void this.tick().catch((error) =>
      this.options.logger?.warn('highlights.retry_failed', String(error))
    );
  }
  private async run(): Promise<{ ran: boolean }> {
    const lock = await this.pool.connect();
    try {
      // Session advisory lock prevents duplicate model calls across API instances.
      const acquired = await lock.query(
        `SELECT pg_try_advisory_lock(hashtextextended(current_schema()||':highlight-discovery',0)) AS ok`
      );
      if (!acquired.rows[0]?.ok) return { ran: false };
      try {
        await this.pool
          .query(`INSERT INTO highlight_discovery_jobs(stream,source_id,event_key,session_id,payload)
          SELECT 'approvals',a.run_id||':'||a.call_id,'expired:'||a.arguments_digest||':'||a.expires_at::text,r.session_id,
            jsonb_build_object('status','expired','tool',a.tool_name,'at',a.expires_at,'expiresAt',a.expires_at,'decidedBy',a.decided_by)
          FROM agent_run_tool_approvals a JOIN agent_runs r ON r.id=a.run_id
          WHERE a.status='approved' AND a.expires_at<=now() AND r.session_id IS NOT NULL
          AND EXISTS(SELECT 1 FROM highlight_discovery_jobs j WHERE j.stream='approvals' AND j.source_id=a.run_id||':'||a.call_id)
          ON CONFLICT DO NOTHING`);
        for (const stream of ['memory', 'approvals', 'semantic']) {
          if (stream === 'semantic' && !this.options.analyzer) continue;
          try {
            const jobs = await this.pool.query<Job>(
              `SELECT j.* FROM highlight_discovery_jobs j
              WHERE j.stream=$1 AND (j.status='pending' OR
                (j.stream<>'semantic' AND j.status='failed' AND j.attempts<5))
              AND j.next_attempt_at<=now()
              AND ($1<>'semantic' OR NOT EXISTS(SELECT 1 FROM highlight_discovery_preferences p WHERE p.session_id=j.session_id AND NOT p.enabled))
              ORDER BY j.created_at,j.source_id,j.event_key LIMIT $2`,
              [
                stream,
                stream === 'semantic'
                  ? (this.options.semanticBudget ?? 5)
                  : (this.options.batchSize ?? 50)
              ]
            );
            for (const job of jobs.rows) {
              // Persist before inference, not after: a crash or missing receipt
              // must never cause the scheduler to issue the same paid call again.
              await this.pool.query(
                `UPDATE highlight_discovery_jobs SET status='failed',attempts=attempts+1,
                 error_code='discovery_interrupted',next_attempt_at=CASE WHEN stream='semantic'
                 THEN 'infinity'::timestamptz ELSE now()+least(300,power(2,least(attempts,8))) * interval '1 second' END,
                 updated_at=clock_timestamp() WHERE stream=$1 AND source_id=$2 AND event_key=$3`,
                [stream, job.source_id, job.event_key]
              );
              try {
                if (stream === 'memory') await this.memory(job);
                else if (stream === 'approvals') await this.approval(job);
                else if (job.session_id) {
                  const session = (
                    await this.pool.query(
                      "SELECT tenant_id FROM sessions WHERE id=$1 AND lifecycle<>'tombstoned'",
                      [job.session_id]
                    )
                  ).rows[0];
                  const fresh = (
                    await this.pool.query(
                      'SELECT 1 FROM session_items WHERE id=$1 AND md5(payload::text)=$2',
                      [job.source_id, job.event_key]
                    )
                  ).rowCount;
                  if (session && fresh)
                    await this.analyzeSession(job.session_id, job.source_id, session.tenant_id);
                }
                await this.pool.query(
                  `UPDATE highlight_discovery_jobs SET status='done',error_code=NULL,updated_at=clock_timestamp() WHERE stream=$1 AND source_id=$2 AND event_key=$3`,
                  [stream, job.source_id, job.event_key]
                );
              } catch (error) {
                await this.pool.query(
                  `UPDATE highlight_discovery_jobs SET status='failed',error_code='discovery_failed',updated_at=clock_timestamp() WHERE stream=$1 AND source_id=$2 AND event_key=$3`,
                  [stream, job.source_id, job.event_key]
                );
                this.options.logger?.warn('highlights.event_failed', {
                  stream,
                  sourceId: job.source_id,
                  error: String(error)
                });
              }
            }
          } catch (error) {
            this.options.logger?.warn('highlights.stream_failed', { stream, error: String(error) });
          }
        }
      } finally {
        await lock.query(
          `SELECT pg_advisory_unlock(hashtextextended(current_schema()||':highlight-discovery',0))`
        );
      }
      return { ran: true };
    } finally {
      lock.release();
    }
  }
  private async memory(job: Job): Promise<void> {
    const row = (
      await this.pool.query(
        `SELECT r.*,v.data,p.data AS prev,
      COALESCE(r.tenant_id,(SELECT u.tenant_id FROM identity_account_memberships m JOIN identity_users u ON u.id=m.user_id WHERE m.account_id=r.scope_id AND m.status='linked' AND u.status='active' LIMIT 1)) AS effective_tenant
      FROM memory_records r JOIN memory_versions v ON v.record_id=r.id AND v.revision=$2
      LEFT JOIN memory_versions p ON p.record_id=r.id AND p.revision=v.revision-1 WHERE r.id=$1`,
        [job.source_id, Number(job.event_key)]
      )
    ).rows[0];
    if (!row || !['personal', 'project'].includes(row.scope_kind)) return;
    const current = row.data;
    const prev = row.prev;
    if (
      prev &&
      ['title', 'body', 'enabled', 'deleted'].every(
        (key) => (prev[key] ?? null) === (current[key] ?? null)
      )
    )
      return;
    if (!row.effective_tenant) throw new Error('memory_owner_unavailable');
    const redacted = job.redacted || row.deleted;
    const label = row.scope_kind === 'personal' ? '个人记忆' : '项目记忆';
    const change = current.deleted
      ? 'forgotten'
      : !prev
        ? 'created'
        : prev.enabled && !current.enabled
          ? 'disabled'
          : 'updated';
    await this.highlights.systemCreate({
      tenantId: row.effective_tenant,
      scope: { kind: row.scope_kind, id: row.scope_id },
      sessionId: job.session_id,
      task: 'memory-events',
      type: 'memory_change',
      title: current.deleted
        ? `${label}已遗忘`
        : `${label}${change === 'created' ? '已建立' : change === 'disabled' ? '已停用' : '已更新'} · 第 ${job.event_key} 版`,
      reason: redacted ? null : `保存了第 ${job.event_key} 版记忆。`,
      excerpt: redacted ? null : clip(String(current.body ?? ''), 240),
      source: {
        kind: 'memory_record',
        id: row.id,
        locator: redacted ? null : { recordId: row.id, revision: Number(job.event_key) },
        eventKey: `memory:${row.id}:${job.event_key}`
      },
      systemKey: `memory:${row.id}:${job.event_key}`,
      redacted,
      occurrence: { change, revision: Number(job.event_key) }
    });
  }
  private async approval(job: Job): Promise<void> {
    const session = (
      await this.pool.query('SELECT tenant_id FROM sessions WHERE id=$1', [job.session_id])
    ).rows[0];
    if (!session) return;
    const p = job.payload;
    const verb: Record<string, string> = {
      approved: '授权使用',
      rejected: '拒绝授权',
      cancelled: '撤销授权',
      revoked: '撤销授权',
      expired: '授权到期'
    };
    await this.highlights.systemCreate({
      tenantId: session.tenant_id,
      scope: { kind: 'session', id: job.session_id! },
      sessionId: job.session_id,
      task: 'approval-events',
      type: 'authorization',
      title: `${verb[String(p.status)] ?? '授权状态变化'} ${p.tool}`,
      reason: typeof p.reason === 'string' ? p.reason : null,
      source: {
        kind: 'tool_approval',
        id: job.source_id,
        eventKey: `approval:${job.source_id}:${job.event_key}`
      },
      systemKey: `approval:${job.source_id}:${job.event_key}`,
      occurrence: p
    });
  }
  private async analyzeSession(
    sessionId: string,
    sourceItemId: string,
    tenantId: string
  ): Promise<number> {
    const owner = await this.sessionOwner(sessionId, tenantId);
    if (!owner) throw new Error('session_owner_unavailable');
    // Recent exchange plus limited prior discussion (§8.1: 不必每轮重扫全部历史).
    const context = await this.pool.query<ItemRow>(
      `SELECT i.id, i.session_id, i.kind, i.payload, i.updated_at, $2 AS tenant_id
       FROM session_items i
       WHERE i.session_id=$1 AND i.kind IN ('user_message','agent_message') AND i.through_seq <= (SELECT through_seq FROM session_items WHERE id=$3) AND ${this.options.sessionItemVisibleSql('i', '$4')}
       ORDER BY i.through_seq DESC LIMIT 12`,
      [sessionId, tenantId, sourceItemId, owner.userId]
    );
    const messages = context.rows
      .slice()
      .reverse()
      .map((row) => ({ row, text: itemTextOf(row.payload) }))
      .filter((entry): entry is { row: ItemRow; text: string } => entry.text !== null)
      .map((entry) => ({
        itemId: entry.row.id,
        role: (entry.row.kind === 'user_message' ? 'user' : 'agent') as 'user' | 'agent',
        text: entry.text
      }));
    if (messages.length < 1) return 0;
    const model = await this.sessionModel(sessionId);
    if (!model) throw new Error('session_model_or_owner_unavailable');
    const { candidates } = await this.options.analyzer!.analyze({
      sessionId,
      modelIdentifier: model,
      actor: owner,
      messages
    });
    const byId = new Map(messages.map((message) => [message.itemId, message]));
    const userTexts = messages.filter((message) => message.role === 'user').map((m) => m.text);
    let created = 0;
    for (const candidate of candidates.slice(0, 5)) {
      const anchor = byId.get(candidate.itemId);
      // The excerpt must be an exact span of the anchored message — no
      // paraphrase may enter storage as a quote.
      if (!anchor || !candidate.excerpt || !anchor.text.includes(candidate.excerpt)) continue;
      const evidence = candidate.evidence ?? [
        { itemId: candidate.itemId, excerpt: candidate.excerpt }
      ];
      if (evidence.some((e) => !byId.get(e.itemId)?.text.includes(e.excerpt))) continue;
      // "已决定" needs human evidence: the anchor is a human message, or the
      // same words appear in one. Otherwise it stays a proposal.
      const confirmation =
        candidate.confirmation === 'human_confirmed' &&
        (anchor.role === 'user' || userTexts.some((text) => text.includes(candidate.excerpt)))
          ? 'human_confirmed'
          : 'proposed';
      const outcome = await this.highlights.systemCreate({
        tenantId,
        scope: { kind: 'session', id: sessionId },
        task: 'semantic-analysis',
        type: candidate.type,
        title: clip(candidate.title, 80),
        reason: clip(candidate.reason, 500),
        excerpt: clip(candidate.excerpt, 400),
        source: {
          kind: 'session_item',
          id: candidate.itemId,
          locator: {
            itemId: candidate.itemId,
            quote: candidate.excerpt,
            prefix:
              anchor.text.slice(
                Math.max(0, anchor.text.indexOf(candidate.excerpt) - 80),
                anchor.text.indexOf(candidate.excerpt)
              ) || null,
            suffix:
              anchor.text.slice(
                anchor.text.indexOf(candidate.excerpt) + candidate.excerpt.length,
                anchor.text.indexOf(candidate.excerpt) + candidate.excerpt.length + 80
              ) || null
          },
          eventKey: `semantic:${sessionId}:${candidate.itemId}:${candidate.type}`
        },
        systemKey: `semantic:${sessionId}:${candidate.itemId}:${candidate.type}`,
        evidenceItemIds: messages.map((message) => message.itemId),
        evidenceTexts: Object.fromEntries(
          messages.map((message) => [message.itemId, message.text])
        ),
        occurrence: {
          confirmation,
          proposedBy: anchor.role,
          evidenceItemIds: [...new Set([candidate.itemId, ...evidence.map((e) => e.itemId)])]
        }
      });
      if (outcome.outcome === 'created') created++;
    }
    return created;
  }

  private async sessionModel(sessionId: string): Promise<string | null> {
    const fromInputs = await this.pool.query<{ model: string | null }>(
      `SELECT authority_ceiling->'executionBinding'->'model'->>'identifier' AS model
       FROM session_inputs WHERE session_id=$1
         AND authority_ceiling->'executionBinding'->'model'->>'identifier' IS NOT NULL
       ORDER BY input_seq DESC LIMIT 1`,
      [sessionId]
    );
    if (fromInputs.rows[0]?.model) return fromInputs.rows[0].model;
    const fromRuns = await this.pool.query<{ model: string | null }>(
      `SELECT input->>'modelId' AS model FROM agent_runs
       WHERE session_id=$1 AND input->>'modelId' IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [sessionId]
    );
    return fromRuns.rows[0]?.model ?? null;
  }

  private async sessionOwner(
    sessionId: string,
    tenantId: string
  ): Promise<{ tenantId: string; userId: string } | null> {
    const result = await this.pool.query<{ principal_id: string }>(
      `SELECT principal_id FROM session_memberships
       WHERE session_id=$1 AND tenant_id=$2 AND principal_type='human' AND role='owner'
         AND status='active' LIMIT 1`,
      [sessionId, tenantId]
    );
    const row = result.rows[0];
    return row ? { tenantId, userId: row.principal_id } : null;
  }
}
