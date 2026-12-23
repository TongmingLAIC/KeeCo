import type { SessionConversationEvent } from '@keeco/contracts';
import type { StorageEngine } from '@keeco/storage/driver';
import { sessionEventVisible, sessionTaskEvent, type SessionEventAccess } from './events.js';
import type { SessionScope } from './ports.js';
import { mapEventRow } from './session-store.js';

interface TaskRecord {
  event?: SessionConversationEvent;
  reply?: boolean;
  evidence?: string[];
}

// A committed assistant event may contain only reasoning, with no reply to link to in Chat.
function hasReply(event: SessionConversationEvent, payload: unknown) {
  if (event.process.visibility === 'trajectory') return false;
  const data = (payload ?? {}) as Record<string, unknown>;
  if (typeof data.outputLength === 'number') return data.outputLength > 0;
  if (typeof data.text === 'string' || typeof data.summary === 'string')
    return [data.text, data.summary].some((value) => typeof value === 'string' && value.trim());
  return !data.reasoningSummaryLength && !data.reasoningSummary && !data.reasoning;
}

export async function readSessionTaskEvents(
  engine: StorageEngine,
  scope: SessionScope,
  sessionId: string,
  seqs: readonly number[],
  access: SessionEventAccess
) {
  const result = new Map<number, TaskRecord>();
  if (!seqs.length) return result;
  const { rows } = await engine.query(
    `SELECT e.* FROM session_events e
     JOIN sessions s ON s.id=e.session_id AND s.tenant_id=? AND s.workspace_id=? AND s.lifecycle<>'tombstoned'
     WHERE e.session_id=? AND e.seq IN (${seqs.map(() => '?').join(',')})`,
    [scope.tenantId, scope.workspaceId, sessionId, ...seqs]
  );
  for (const row of rows) {
    const record = mapEventRow(row);
    if (!record.itemId) {
      if (sessionEventVisible(record, access)) result.set(record.seq, {});
      continue;
    }
    const event = sessionTaskEvent(record, access);
    if (!event) continue;
    const evidence =
      event.type === 'knowledge.retrieved' ? knowledgeReferences(record.payload) : [];
    result.set(record.seq, {
      event,
      ...(event.process.kind === 'assistant' ? { reply: hasReply(event, record.payload) } : {}),
      ...(evidence.length ? { evidence } : {})
    });
  }
  return result;
}

// A later progress message must never replace the reply explicitly named at settlement.
export async function readSessionTaskResults(
  engine: StorageEngine,
  scope: SessionScope,
  runs: ReadonlyMap<string, { sessionId: string; access: SessionEventAccess }>
) {
  const results = new Map<string, SessionConversationEvent>();
  if (!runs.size) return results;
  const { rows } = await engine.query(
    `SELECT e.* FROM agent_runs r
     JOIN session_events t ON t.session_id=r.session_id AND t.item_id='run:'||r.id
       AND t.type='run.settled' AND t.source_kind='run' AND t.source_id=r.id
     JOIN session_events e ON e.session_id=r.session_id AND e.source_kind='run' AND e.source_id=r.id
       AND e.item_id IN (t.item_id,t.payload->>'resultItemId')
     WHERE r.id IN (${[...runs].map(() => '?').join(',')}) AND r.tenant_id=? AND r.workspace_id=?
     ORDER BY e.seq`,
    [...runs.keys(), scope.tenantId, scope.workspaceId]
  );
  const events = new Map<string, Map<string, SessionConversationEvent>>();
  for (const row of rows) {
    const record = mapEventRow(row);
    const runId = record.source.id;
    const run = runs.get(runId);
    if (!run || run.sessionId !== record.sessionId) continue;
    const event = sessionTaskEvent(record, run.access);
    if (!event || event.process.runId !== runId) continue;
    if (event.process.kind === 'assistant' && !hasReply(event, record.payload)) continue;
    const items = events.get(runId) ?? new Map<string, SessionConversationEvent>();
    items.set(event.itemId, event);
    events.set(runId, items);
  }
  for (const [runId, items] of events) {
    const end = items.get('run:' + runId);
    if (end?.type !== 'run.settled') continue;
    const itemId = end.process.resultItemId ?? end.itemId;
    const result = items.get(itemId);
    if (result?.process.kind === 'assistant') results.set(runId, result);
  }
  return results;
}

function knowledgeReferences(payload: unknown): string[] {
  const data = payload as { baseId?: unknown; detail?: unknown } | null;
  if (typeof data?.baseId !== 'string' || !/^[\w.-]{1,160}$/.test(data.baseId)) return [];
  const base = 'knowledge:' + data.baseId;
  const documents = new Set<string>();
  if (typeof data.detail === 'string') {
    try {
      const detail = JSON.parse(data.detail);
      if (detail?.baseId === data.baseId && Array.isArray(detail.hits))
        for (const hit of detail.hits) {
          const id = hit?.engineDocumentId;
          if (typeof id === 'string' && /^[\w.-]{1,200}$/.test(id))
            documents.add(base + '/document:' + id);
        }
    } catch {
      // A legacy reference may still identify its collection without any document IDs.
    }
  }
  return documents.size ? [...documents] : [base];
}
