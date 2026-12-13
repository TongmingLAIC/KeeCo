/** Candidate filtering only; visibility and interaction authority are checked by readers. */
export function needsAttention(kind: string, value: unknown): boolean {
  const payload = value as {
    status?: string;
    answered?: boolean;
    approval?: { status?: string };
    decision?: { providerKind?: string; point?: string; status?: string };
  } | null;
  return (
    (kind === 'question' &&
      payload?.answered !== true &&
      !['answered', 'resolved', 'cancelled', 'canceled', 'expired'].includes(
        payload?.status ?? ''
      )) ||
    (kind === 'call' && payload?.approval?.status === 'pending') ||
    (payload?.decision?.providerKind === 'human' &&
      payload.decision.point === 'agent.failure.recover' &&
      ['pending', 'answered'].includes(payload.decision.status ?? ''))
  );
}

export function attentionSql(dialect: 'pg' | 'sqlite', alias: string): string {
  const field = (path: string) =>
    dialect === 'pg'
      ? `${alias}.payload #>> '{${path.split('.').join(',')}}'`
      : `CAST(json_extract(${alias}.payload, '$.${path}') AS TEXT)`;
  return `((${alias}.kind='question' AND COALESCE(${field('answered')}, '') NOT IN ('true', '1')
    AND COALESCE(${field('status')}, '') NOT IN ('answered','resolved','cancelled','canceled','expired'))
    OR (${alias}.kind='call' AND ${field('approval.status')}='pending')
    OR (${field('decision.providerKind')}='human' AND ${field('decision.point')}='agent.failure.recover'
      AND ${field('decision.status')} IN ('pending','answered')))`;
}

/** Unprojected events and active runs remain candidates until their durable facts are folded. */
export function attentionSessionsSql(includeRunning = true): string {
  return `s.lifecycle='open' AND (
    EXISTS (SELECT 1 FROM session_items ai WHERE ai.session_id=s.id AND ai.tenant_id=s.tenant_id
      AND ai.needs_attention)
    OR EXISTS (SELECT 1 FROM session_events ae WHERE ae.session_id=s.id AND ae.item_id IS NOT NULL
      AND (ae.type IN ('question.asked','question.answered','call.updated','decision.requested','decision.recorded')
        OR ae.has_decision)
      AND ae.seq > COALESCE((SELECT durable_offset FROM session_projection_offsets ao
        WHERE ao.session_id=s.id AND ao.source_kind='session' AND ao.source_event_id='log'
          AND ao.projection_kind='items'), -1))
    ${
      includeRunning
        ? `OR EXISTS (SELECT 1 FROM agent_runs ar WHERE ar.session_id=s.id AND ar.tenant_id=s.tenant_id
      AND ar.status='running')`
        : ''
    })`;
}

export function attentionEvent(type: string, payload: unknown): boolean {
  return (
    [
      'question.asked',
      'question.answered',
      'call.updated',
      'decision.requested',
      'decision.recorded'
    ].includes(type) || (payload as { decision?: unknown } | null)?.decision != null
  );
}
