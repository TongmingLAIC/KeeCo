import { newEntityId } from '@keeco/ids';
import type { MobileOperationReceipt } from '@keeco/contracts/mobile-device';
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
  receipt?: MobileOperationReceipt;
};
export type DeviceOperation = Omit<DeviceAccessEntry, 'ref' | 'at'> & {
  receipt: MobileOperationReceipt;
};

/** Older reads included the selected lists and sometimes a single app filter. */
function receiptScope(scope: Record<string, unknown>) {
  const { apps, calendars, models, app: _app, ...summary } = scope;
  const selected = apps ?? calendars ?? models;
  if (Array.isArray(selected)) summary.selectedCount = new Set(selected).size;
  return summary;
}

/** The owner's bounded history is independent of the run ledger. Legacy rows contain only scope. */
export class DeviceAccessLog {
  constructor(private readonly engine: Pick<StorageEngine, 'query'>) {}

  async add(
    ownerId: string,
    access: Omit<DeviceAccessEntry, 'ref' | 'at'>,
    at: Date
  ): Promise<void> {
    const scope = receiptScope(access.scope);
    await this.engine.query(
      'INSERT INTO device_access_log(owner_id,id,action,scope,count,truncated,at) VALUES (?,?,?,?,?,?,?)',
      [
        ownerId,
        newEntityId(),
        access.action,
        JSON.stringify(access.receipt ? { ...scope, receipt: access.receipt } : scope),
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
    return rows.map((row) => {
      const { receipt, ...scope } = (
        typeof row['scope'] === 'string' ? JSON.parse(row['scope']) : row['scope']
      ) as Record<string, unknown> & { receipt?: MobileOperationReceipt };
      return {
        ref: String(row['id']),
        action: String(row['action']),
        at: new Date(String(row['at'])).toISOString(),
        count: Number(row['count']),
        ...(Number(row['truncated']) === 1 ? { truncated: true as const } : {}),
        scope: receiptScope(scope),
        ...(receipt ? { receipt } : {})
      };
    });
  }
}
