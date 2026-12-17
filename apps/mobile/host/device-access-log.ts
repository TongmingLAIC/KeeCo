import { newEntityId } from '@keeco/ids';
import { defineTable, type StorageEngine } from '@keeco/storage/driver';

export const deviceAccessLogTable = defineTable({
  name: 'device_access_log',
  columns: {
    owner_id: { type: 'text' },
    id: { type: 'text', primaryKey: true },
    action: { type: 'text' },
    scope: { type: 'json' },
    count: { type: 'integer' },
    truncated: { type: 'boolean' },
    at: { type: 'timestamp' }
  },
  indexes: [{ name: 'device_access_log_owner_at', columns: ['owner_id', 'at'] }]
});

const KEPT = 200;
export type DeviceAccessEntry = {
  ref: string;
  action: string;
  at: string;
  count: number;
  truncated?: true;
  scope: Record<string, unknown>;
};

/** The account's latest device reads, for its own pages. The run event is the audit record; this
 * keeps what was asked and how much came back, never the content. */
export class DeviceAccessLog {
  constructor(private readonly engine: StorageEngine) {}

  async add(
    ownerId: string,
    access: { action: string; scope: Record<string, unknown>; count: number; truncated?: true },
    at: Date
  ): Promise<void> {
    await this.engine.query(
      'INSERT INTO device_access_log(owner_id,id,action,scope,count,truncated,at) VALUES (?,?,?,?,?,?,?)',
      [
        ownerId,
        newEntityId(),
        access.action,
        JSON.stringify(access.scope),
        access.count,
        access.truncated === true ? 1 : 0,
        at.toISOString()
      ]
    );
    await this.engine.query(
      `DELETE FROM device_access_log WHERE owner_id=? AND id NOT IN
       (SELECT id FROM device_access_log WHERE owner_id=? ORDER BY at DESC, id DESC LIMIT ${KEPT})`,
      [ownerId, ownerId]
    );
  }

  async recent(
    ownerId: string,
    actions: readonly string[],
    limit: number
  ): Promise<DeviceAccessEntry[]> {
    const rows = (
      await this.engine.query(
        `SELECT id,action,scope,count,truncated,at FROM device_access_log
         WHERE owner_id=? AND action IN (${actions.map(() => '?').join(',')})
         ORDER BY at DESC, id DESC LIMIT ?`,
        [ownerId, ...actions, limit]
      )
    ).rows;
    return rows.map((row) => ({
      ref: String(row['id']),
      action: String(row['action']),
      at: new Date(String(row['at'])).toISOString(),
      count: Number(row['count']),
      ...(Number(row['truncated']) === 1 ? { truncated: true as const } : {}),
      scope: (typeof row['scope'] === 'string' ? JSON.parse(row['scope']) : row['scope']) as Record<
        string,
        unknown
      >
    }));
  }
}
