import { newEntityId } from '@keeco/ids';
import {
  replyFeedbackSchema,
  type ReplyFeedbackInput,
  type ReplyFeedbackView
} from '@keeco/contracts';
import { defineTable, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import { contentSourceInputSeq, contentVisible, type ReadingPosition } from './policy.js';
import type { SessionProjectionStore } from './projection.js';

export const REPLY_FEEDBACK_SOURCE = 'session-reply-feedback/v1';
type ReplyReference = { tenantId: string; userId: string; sessionId: string; itemId: string };
export async function visibleFeedbackReply(
  store: Pick<SessionProjectionStore, 'listItems'>,
  { tenantId, sessionId, itemId }: ReplyReference,
  position: ReadingPosition
): Promise<boolean> {
  const [item] = await store.listItems({ tenantId }, sessionId, { itemIds: [itemId], limit: 1 });
  return (
    item?.kind === 'agent_message' &&
    item.sessionId === sessionId &&
    item.itemId === itemId &&
    contentVisible(position, item.audience, contentSourceInputSeq(item.payload))
  );
}

const referenceKey = (value: ReplyReference) => JSON.stringify([value.sessionId, value.itemId]);
const viewOf = (row: Record<string, EngineValue>): ReplyFeedbackView => ({
  ...replyFeedbackSchema.parse(JSON.parse(String(row['description']))),
  id: String(row['id']),
  updatedAt: new Date(String(row['updated_at'])).toISOString()
});
export interface ReplyFeedbackStore {
  read(reference: ReplyReference): Promise<ReplyFeedbackView | null>;
  save(reference: ReplyReference, input: ReplyFeedbackInput): Promise<ReplyFeedbackView>;
}

/** Reply feedback of every host; the host supplies the engine. */
export class SqlReplyFeedbackStore implements ReplyFeedbackStore {
  constructor(private readonly engine: StorageEngine) {}
  private async latest(key: readonly string[]) {
    return (
      await this.engine.query(
        `SELECT id, description, updated_at FROM ${await feedbackTable(this.engine)} WHERE tenant_id=? AND user_id=? AND source=? AND title=? ORDER BY created_at DESC LIMIT 1`,
        key
      )
    ).rows[0];
  }
  async read(value: ReplyReference) {
    const row = await this.latest([
      value.tenantId,
      value.userId,
      REPLY_FEEDBACK_SOURCE,
      referenceKey(value)
    ]);
    return row ? viewOf(row) : null;
  }
  async save(value: ReplyReference, input: ReplyFeedbackInput) {
    const key = [value.tenantId, value.userId, REPLY_FEEDBACK_SOURCE, referenceKey(value)];
    return this.engine.coordinate(JSON.stringify(key), async () => {
      const table = await feedbackTable(this.engine);
      const existing = await this.latest(key);
      const description = JSON.stringify(input);
      const now = new Date().toISOString();
      const result = existing
        ? await this.engine.query(
            `UPDATE ${table} SET description=?, category=?, updated_at=? WHERE id=? RETURNING id, description, updated_at`,
            [description, input.rating, now, String(existing['id'])]
          )
        : await this.engine.query(
            `INSERT INTO ${table} (id, tenant_id, user_id, source, title, description, category, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id, description, updated_at`,
            [newEntityId(), ...key, description, input.rating, now, now]
          );
      return viewOf(result.rows[0]!);
    });
  }
}

export const feedbackRecordsTable = defineTable({
  name: 'feedback_records',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    title: { type: 'text' },
    description: { type: 'text' },
    category: { type: 'text' },
    source: { type: 'text' },
    contact_email: { type: 'text' },
    status: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  }
});

/**
 * During the coordinated schema rename, current workspace code can run on
 * either schema generation. The only legacy table-name dependency lives here.
 * Resolve per operation so the cutover does not leave a stale cached relation.
 * Identifiers are a closed set; never interpolate caller-provided names.
 */
export async function feedbackTable(
  engine: StorageEngine
): Promise<'feedback_records' | 'aaas_agent_requests'> {
  return (await engine.describe('feedback_records')).length > 0
    ? 'feedback_records'
    : 'aaas_agent_requests';
}
