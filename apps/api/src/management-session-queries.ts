import type { EngineValue, StorageEngine } from '@keeco/storage';
import type { ManagementScope } from '@keeco/identity';
import { EXPLICIT_SESSION_TITLE_SOURCES, visibleSessionTitle } from '@keeco/session';
import { z } from 'zod';

const timestamp = z.string().datetime({ offset: true }).optional();
export const sessionMonitorQuery = z
  .object({
    q: z.string().trim().max(200).default(''),
    owner: z.string().trim().max(200).default(''),
    status: z
      .enum(['', 'pending', 'running', 'succeeded', 'failed', 'canceled', 'canceling', 'idle'])
      .default(''),
    lifecycle: z.enum(['', 'open', 'archived']).default(''),
    from: timestamp,
    to: timestamp,
    page: z.coerce.number().int().min(1).max(100000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20)
  })
  .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to));

export interface RequestFact {
  id: string;
  model: string | null;
  input: number | null;
  output: number | null;
  status: string;
}

/** Gateway request traces bound to session runs, where the host records them. */
export interface SessionMonitorRequests {
  sessionsFor(tenantId: string, workspaceId: string, requestId: string): Promise<string[]>;
  counts(tenantId: string, workspaceId: string, sessionIds: string[]): Promise<Map<string, number>>;
  facts(tenantId: string, sessionId: string, seqs: number[]): Promise<Map<number, RequestFact[]>>;
}

const text = (value: EngineValue | undefined) => (typeof value === 'string' ? value : null);
const iso = (value: unknown) => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? null : new Date(at).toISOString();
};
const json = (value: EngineValue | undefined): Record<string, unknown> | null => {
  if (typeof value !== 'string') return null;
  const parsed = JSON.parse(value) as unknown;
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
};
const contains = (s: string) => `%${s.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
const marks = (n: number) => Array.from({ length: n }, () => '?').join(',');

// Resolve historical user IDs and current account IDs only within the enterprise.
// Left memberships remain useful for historical attribution; they confer no access here.
const PERSON_CANDIDATES = `SELECT u.id AS user_id, m.account_id, u.display_name, u.email
  FROM identity_users u
  LEFT JOIN identity_account_memberships m ON m.user_id=u.id AND m.tenant_id=u.tenant_id
  WHERE u.tenant_id=?`;

async function people(engine: StorageEngine, tenantId: string, ids: readonly string[]) {
  const wanted = [...new Set(ids)];
  const found = new Map<string, { userId: string; name: string | null; email: string | null }>();
  if (!wanted.length) return found;
  const { rows } = await engine.query(
    `${PERSON_CANDIDATES} AND (u.id IN (${marks(wanted.length)}) OR m.account_id IN (${marks(wanted.length)}))`,
    [tenantId, ...wanted, ...wanted]
  );
  for (const id of wanted) {
    const candidates = rows
      .filter((row) => row.user_id === id || row.account_id === id)
      .sort(
        (a, b) =>
          Number(b.user_id === id) - Number(a.user_id === id) ||
          String(a.user_id).localeCompare(String(b.user_id))
      );
    const person = candidates[0];
    if (person)
      found.set(id, {
        userId: String(person.user_id),
        name: text(person.display_name),
        email: text(person.email)
      });
  }
  return found;
}

const humanOwners = (rows: readonly Record<string, EngineValue>[]) =>
  rows.flatMap((row) => (row.owner_type === 'human' ? [String(row.owner_id)] : []));

// Enterprise monitoring grants metadata access independently of the session's history grant.
const titleReader = `LEFT JOIN session_memberships reader
  ON reader.tenant_id=s.tenant_id AND reader.session_id=s.id
  AND reader.principal_type='human' AND reader.principal_id=? AND reader.status='active'
  AND (reader.history_grant OR reader.history_from_input_seq=0)`;
const titleColumns = 's.title, s.title_source, reader.session_id AS full_history_for';
const titleOf = (row: Record<string, EngineValue>) =>
  visibleSessionTitle(String(row.title), row.title_source, row.full_history_for ? 0 : undefined);
type MonitorReader = Pick<ManagementScope, 'tenantId' | 'userId'>;

export async function listEnterpriseSessions(
  engine: StorageEngine,
  requests: SessionMonitorRequests | undefined,
  { tenantId, userId }: MonitorReader,
  workspaceId: string,
  query: z.infer<typeof sessionMonitorQuery>,
  exactSessionId?: string
) {
  const values: EngineValue[] = [userId, tenantId, workspaceId];
  const where = ['s.tenant_id=?', 's.workspace_id=?', "s.lifecycle<>'tombstoned'"];
  if (exactSessionId) {
    where.push('s.id=?');
    values.push(exactSessionId);
  }
  if (query.q) {
    const pattern = contains(query.q);
    const bound = requests ? await requests.sessionsFor(tenantId, workspaceId, query.q) : [];
    where.push(
      `(((reader.session_id IS NOT NULL OR s.title_source IN (${marks(EXPLICIT_SESSION_TITLE_SOURCES.length)}))
         AND LOWER(s.title) LIKE ? ESCAPE '\\') OR LOWER(s.id) LIKE ? ESCAPE '\\'${bound.length ? ` OR s.id IN (${marks(bound.length)})` : ''})`
    );
    values.push(...EXPLICIT_SESSION_TITLE_SOURCES, pattern, pattern, ...bound);
  }
  if (query.owner) {
    const pattern = contains(query.owner);
    where.push(`(LOWER(s.owner_id) LIKE ? ESCAPE '\\' OR (s.owner_type='human' AND EXISTS (
      SELECT 1 FROM identity_users u
      LEFT JOIN identity_account_memberships m ON m.user_id=u.id AND m.tenant_id=u.tenant_id
      WHERE u.tenant_id=s.tenant_id AND (u.id=s.owner_id OR m.account_id=s.owner_id)
        AND (LOWER(u.display_name) LIKE ? ESCAPE '\\' OR LOWER(u.email) LIKE ? ESCAPE '\\'))))`);
    values.push(pattern, pattern, pattern);
  }
  if (query.lifecycle) {
    where.push('s.lifecycle=?');
    values.push(query.lifecycle);
  }
  if (query.from) {
    where.push('s.updated_at>=?');
    values.push(new Date(query.from).toISOString());
  }
  if (query.to) {
    where.push('s.updated_at<=?');
    values.push(new Date(query.to).toISOString());
  }
  const latest = (column: string) => `(SELECT r.${column} FROM agent_runs r
    WHERE r.tenant_id=s.tenant_id AND r.session_id=s.id AND r.workspace_id=s.workspace_id
    ORDER BY r.created_at DESC, r.id DESC LIMIT 1)`;
  const matching = `SELECT * FROM (SELECT s.id, ${titleColumns}, s.owner_id, s.owner_type, s.lifecycle,
      s.created_at, s.updated_at, ${latest('id')} AS run_id, COALESCE(${latest('status')},'idle') AS status
    FROM sessions s ${titleReader} WHERE ${where.join(' AND ')}) x${query.status ? ' WHERE x.status=?' : ''}`;
  if (query.status) values.push(query.status);
  // The window count keeps the total aligned with the returned rows during live updates.
  const { rows } = await engine.query(
    `SELECT m.*, COUNT(*) OVER () AS total FROM (${matching}) m
     ORDER BY m.updated_at DESC, m.id DESC LIMIT ? OFFSET ?`,
    [...values, query.pageSize, (query.page - 1) * query.pageSize]
  );
  const total = rows.length
    ? Number(rows[0]!.total)
    : Number(
        (await engine.query(`SELECT COUNT(*) AS total FROM (${matching}) m`, values)).rows[0]!.total
      );
  const ids = rows.map((row) => String(row.id));
  const [owners, counts] = await Promise.all([
    people(engine, tenantId, humanOwners(rows)),
    requests && !exactSessionId && ids.length
      ? requests.counts(tenantId, workspaceId, ids)
      : undefined
  ]);
  return {
    sessions: rows.map((row) => {
      const owner = row.owner_type === 'human' ? owners.get(String(row.owner_id)) : undefined;
      return {
        id: String(row.id),
        title: titleOf(row),
        ownerId: String(row.owner_id),
        ownerType: String(row.owner_type),
        ownerName: owner?.name ?? null,
        ownerEmail: owner?.email ?? null,
        lifecycle: String(row.lifecycle),
        status: String(row.status),
        runId: text(row.run_id),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        ...(counts ? { requestCount: counts.get(String(row.id)) ?? 0 } : {})
      };
    }),
    total,
    page: query.page,
    pageSize: query.pageSize
  };
}

const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);

export async function listRunHistory(
  engine: StorageEngine,
  { tenantId, userId }: MonitorReader,
  workspaceId: string,
  options: { beforeId?: string; runId?: string }
) {
  const now = await engine.now();
  // The cursor compares with the stored instant so its precision never skips a run.
  const { rows } = await engine.query(
    `SELECT r.id, r.session_id, ${titleColumns}, r.status, r.created_at, r.updated_at, r.binding, r.failure,
       s.owner_id, s.owner_type,
       CASE WHEN r.status='running' AND EXISTS(SELECT 1 FROM session_questions q WHERE q.tenant_id=r.tenant_id
         AND q.session_id=s.id AND q.asked_by_run=r.id AND q.status='asked') THEN 1 ELSE 0 END AS awaits_answer,
       CASE WHEN r.status='running' AND EXISTS(SELECT 1 FROM agent_run_tool_approvals a WHERE a.run_id=r.id
         AND a.status='pending' AND a.expires_at>?) THEN 1 ELSE 0 END AS awaits_approval,
       (SELECT COUNT(*) FROM agent_runs earlier WHERE earlier.tenant_id=r.tenant_id
         AND earlier.workspace_id=r.workspace_id AND earlier.session_id=r.session_id
         AND (earlier.created_at<r.created_at OR (earlier.created_at=r.created_at AND earlier.id<=r.id))) AS session_round
     FROM agent_runs r JOIN sessions s ON s.id=r.session_id AND s.tenant_id=r.tenant_id AND s.workspace_id=r.workspace_id
     ${titleReader}
     LEFT JOIN agent_runs cursor_run ON cursor_run.id=? AND cursor_run.tenant_id=r.tenant_id
     WHERE r.tenant_id=? AND r.workspace_id=? AND s.lifecycle<>'tombstoned'
       AND (CAST(? AS TEXT) IS NULL OR r.created_at<cursor_run.created_at
         OR (r.created_at=cursor_run.created_at AND r.id<cursor_run.id))
       AND (CAST(? AS TEXT) IS NULL OR r.id=?)
     ORDER BY r.created_at DESC, r.id DESC LIMIT 101`,
    [
      now,
      userId,
      options.beforeId ?? null,
      tenantId,
      workspaceId,
      options.beforeId ?? null,
      options.runId ?? null,
      options.runId ?? null
    ]
  );
  const owners = await people(engine, tenantId, humanOwners(rows));
  const items = rows.map((row) => {
    const owner = row.owner_type === 'human' ? owners.get(String(row.owner_id)) : undefined;
    const agent = json(row.binding)?.['agent'] as Record<string, unknown> | undefined;
    const failure = json(row.failure);
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      title: titleOf(row),
      status: String(row.status),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      runtimeRevisionId: typeof agent?.['revisionId'] === 'string' ? agent['revisionId'] : null,
      failureCode: typeof failure?.['code'] === 'string' ? failure['code'] : null,
      awaitsAnswer: Number(row.awaits_answer) === 1,
      awaitsApproval: Number(row.awaits_approval) === 1,
      ownerName: owner?.name ?? null,
      ownerEmail: owner?.email ?? null,
      sessionRound: Number(row.session_round)
    };
  });
  const last = items[99];
  return {
    items: items.slice(0, 100),
    next: items.length > 100 && last ? { before: last.createdAt, beforeId: last.id } : null
  };
}

export async function listSessionAuthorizations(
  engine: StorageEngine,
  tenantId: string,
  sessionId: string,
  page: number,
  target?: { runId: string; callId: string }
) {
  const now = Date.parse(await engine.now());
  const [runId, callId] = target ? [target.runId, target.callId] : [null, null];
  // One statement reads both approval sources from the same state.
  const { rows } = await engine.query(
    `SELECT a.run_id, a.call_id, a.tool_name AS tool, a.status, a.reason, a.requested_at,
       a.expires_at, a.decided_at, a.decided_by, a.policy_side_effect AS side_effect,
       NULL AS approval, r.status AS run_status, 'runtime' AS source
     FROM agent_run_tool_approvals a JOIN agent_runs r ON r.id=a.run_id
     WHERE r.tenant_id=? AND r.session_id=?
       AND (CAST(? AS TEXT) IS NULL OR (a.run_id=? AND a.call_id=?))
     UNION ALL
     SELECT c.run_id, c.id, c.capability_id, NULL, NULL, NULL, NULL, NULL, NULL, c.side_effect,
       c.approval, r.status, 'ledger'
     FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id
     WHERE r.tenant_id=? AND r.session_id=? AND c.kind='tool' AND c.approval IS NOT NULL
       AND (CAST(? AS TEXT) IS NULL OR (c.run_id=? AND c.id=?))`,
    [tenantId, sessionId, runId, runId, callId, tenantId, sessionId, runId, runId, callId]
  );
  const all = rows.flatMap((row) => {
    const ledger = row.source === 'ledger' ? json(row.approval) : null;
    if (row.source === 'ledger' && !ledger) return [];
    const recorded = String((ledger ? ledger['status'] : row.status) ?? '');
    const expiresAt = ledger ? null : iso(row.expires_at);
    const status =
      recorded !== 'pending'
        ? recorded
        : TERMINAL.has(String(row.run_status))
          ? 'cancelled'
          : expiresAt && Date.parse(expiresAt) <= now
            ? 'expired'
            : recorded;
    const decidedBy = ledger ? ledger['decidedBy'] : row.decided_by;
    return [
      {
        runId: String(row.run_id),
        callId: String(row.call_id),
        tool: String(row.tool),
        status,
        reason: (ledger ? ledger['reason'] : row.reason) ?? null,
        requestedAt: iso(ledger ? ledger['requestedAt'] : row.requested_at),
        expiresAt,
        decidedAt: iso(ledger ? ledger['decidedAt'] : row.decided_at),
        decidedBy: typeof decidedBy === 'string' ? decidedBy : null,
        sideEffect: text(row.side_effect),
        mode: ledger && typeof ledger['mode'] === 'string' ? ledger['mode'] : null,
        source: String(row.source)
      }
    ];
  });
  all.sort(
    (a, b) =>
      (b.requestedAt ?? '￿').localeCompare(a.requestedAt ?? '￿') ||
      a.runId.localeCompare(b.runId) ||
      a.callId.localeCompare(b.callId) ||
      a.source.localeCompare(b.source)
  );
  const window = all.slice((page - 1) * 20, page * 20);
  const deciders = await people(
    engine,
    tenantId,
    window.flatMap((a) => (a.decidedBy ? [a.decidedBy] : []))
  );
  return {
    authorizations: window.map((a) => ({
      ...a,
      decidedByName: (a.decidedBy && deciders.get(a.decidedBy)?.name) ?? null
    })),
    total: all.length,
    page,
    pageSize: 20
  };
}
