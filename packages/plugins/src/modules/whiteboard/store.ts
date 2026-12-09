import { defineTable, type StorageEngine } from '@keeco/storage/driver';
import { entityId, type Whiteboard, type WhiteboardListRow } from './model.js';
import { serializeWhiteboard } from './store-body.js';

export interface WhiteboardListOptions {
  limit: number;
  before?: { id: string; updatedAt: string };
}
export interface WhiteboardStore {
  read(id: string): Promise<Whiteboard | null>;
  list(ownerId: string, options?: WhiteboardListOptions): Promise<WhiteboardListRow[]>;
  save(board: Whiteboard, previousVersion: number | null): Promise<boolean>;
}
export const whiteboardsTable = defineTable({
  name: 'whiteboards',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_id: { type: 'text' },
    title: { type: 'text' },
    version: { type: 'integer' },
    updated_at: { type: 'timestamp' },
    body: { type: 'json' }
  }
});

/** The whiteboard store of every host; the host supplies the engine and owns authorization. */
export function createWhiteboardStore(engine: StorageEngine): WhiteboardStore {
  return {
    async read(id) {
      if (!entityId.safeParse(id).success) return null;
      const row = (await engine.query('SELECT body FROM whiteboards WHERE id = ?', [id])).rows[0];
      return row ? (JSON.parse(String(row['body'])) as Whiteboard) : null;
    },
    async list(ownerId, options) {
      const before = options?.before;
      return (
        await engine.query(
          `SELECT id, title, updated_at FROM whiteboards WHERE owner_id = ?${before ? ' AND (updated_at, id) < (?, ?)' : ''} ORDER BY updated_at DESC, id DESC${options ? ' LIMIT ?' : ''}`,
          [
            ownerId,
            ...(before ? [before.updatedAt, before.id] : []),
            ...(options ? [options.limit] : [])
          ]
        )
      ).rows.map((row) => ({
        id: String(row['id']),
        title: String(row['title']),
        updatedAt: String(row['updated_at'])
      }));
    },
    async save(board, previous) {
      const body = serializeWhiteboard(board);
      const result =
        previous === null
          ? await engine.query(
              'INSERT INTO whiteboards (id, owner_id, title, version, updated_at, body) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
              [board.id, board.ownerId, board.title, board.version, board.updatedAt, body]
            )
          : await engine.query(
              'UPDATE whiteboards SET title = ?, version = ?, updated_at = ?, body = ? WHERE id = ? AND owner_id = ? AND version = ?',
              [board.title, board.version, board.updatedAt, body, board.id, board.ownerId, previous]
            );
      return result.changes === 1;
    }
  };
}
