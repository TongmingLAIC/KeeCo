import { applyReplyFeedbackSchema } from '@keeco/local-schema';
import { SqlReplyFeedbackStore } from '@keeco/session';
import { sqliteEngine, type SqliteDatabase } from '@keeco/storage';

export {
  REPLY_FEEDBACK_SOURCE,
  SqlReplyFeedbackStore,
  feedbackRecordsTable,
  feedbackTable,
  type ReplyFeedbackStore
} from '@keeco/session';

export async function openSqliteReplyFeedbackStore(db: SqliteDatabase) {
  await applyReplyFeedbackSchema(db);
  return new SqlReplyFeedbackStore(sqliteEngine(db));
}
