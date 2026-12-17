import type { MobileDeviceSignalSource } from '@keeco/contracts/mobile-device';
import { newEntityId } from '@keeco/ids';
import { defineTable, type StorageEngine } from '@keeco/storage/driver';

export const deviceSignalsTable = defineTable({
  name: 'device_signals',
  columns: {
    owner_id: { type: 'text' },
    id: { type: 'text', primaryKey: true },
    source: { type: 'text' },
    external_ref: { type: 'text' },
    at: { type: 'timestamp' },
    record: { type: 'json' }
  },
  unique: [['owner_id', 'source', 'external_ref']],
  indexes: [{ name: 'device_signals_owner_at', columns: ['owner_id', 'at'] }]
});
export const deviceSignalCursorsTable = defineTable({
  name: 'device_signal_cursors',
  columns: {
    owner_id: { type: 'text' },
    source: { type: 'text' },
    seen_at: { type: 'timestamp' }
  },
  unique: [['owner_id', 'source']]
});

const KEPT = 500;
const DAYS = 30;
export type DeviceSignalRow = {
  ref: string;
  source: MobileDeviceSignalSource;
  at: string;
  record: Record<string, unknown>;
};

/** What arrived on the phone for the domains an account subscribed, until a run takes it. A taken
 * signal is deleted: the phone's own data stays the only lasting copy. */
export class DeviceSignalStore {
  constructor(private readonly engine: StorageEngine) {}

  async seen(ownerId: string, source: MobileDeviceSignalSource): Promise<number | undefined> {
    const row = (
      await this.engine.query(
        'SELECT seen_at FROM device_signal_cursors WHERE owner_id=? AND source=?',
        [ownerId, source]
      )
    ).rows[0];
    return row ? Date.parse(String(row['seen_at'])) : undefined;
  }

  async advance(ownerId: string, source: MobileDeviceSignalSource, at: number): Promise<void> {
    await this.engine.query(
      `INSERT INTO device_signal_cursors(owner_id,source,seen_at) VALUES (?,?,?)
       ON CONFLICT(owner_id,source) DO UPDATE SET seen_at=excluded.seen_at`,
      [ownerId, source, new Date(at).toISOString()]
    );
  }

  /** Ending a subscription drops its cursor and whatever it collected and nobody took. */
  async forget(ownerId: string, source: MobileDeviceSignalSource): Promise<void> {
    await this.engine.query('DELETE FROM device_signal_cursors WHERE owner_id=? AND source=?', [
      ownerId,
      source
    ]);
    await this.engine.query('DELETE FROM device_signals WHERE owner_id=? AND source=?', [
      ownerId,
      source
    ]);
  }

  /** False when this record is already waiting. */
  async add(
    ownerId: string,
    source: MobileDeviceSignalSource,
    externalRef: string,
    at: string,
    record: Record<string, unknown>
  ): Promise<boolean> {
    const added = await this.engine.query(
      `INSERT INTO device_signals(owner_id,id,source,external_ref,at,record) VALUES (?,?,?,?,?,?)
       ON CONFLICT(owner_id,source,external_ref) DO NOTHING RETURNING id`,
      [ownerId, newEntityId(), source, externalRef, at, JSON.stringify(record)]
    );
    return added.rows.length > 0;
  }

  async prune(ownerId: string, now: number): Promise<void> {
    await this.engine.query('DELETE FROM device_signals WHERE owner_id=? AND at<?', [
      ownerId,
      new Date(now - DAYS * 86400000).toISOString()
    ]);
    await this.engine.query(
      `DELETE FROM device_signals WHERE owner_id=? AND id NOT IN
       (SELECT id FROM device_signals WHERE owner_id=? ORDER BY at DESC LIMIT ${KEPT})`,
      [ownerId, ownerId]
    );
  }

  async take(
    ownerId: string,
    source: MobileDeviceSignalSource | undefined,
    limit: number
  ): Promise<{ signals: DeviceSignalRow[]; more: boolean }> {
    const rows = (
      await this.engine.query(
        `SELECT id,source,at,record FROM device_signals WHERE owner_id=?${source ? ' AND source=?' : ''}
         ORDER BY at,id LIMIT ?`,
        [ownerId, ...(source ? [source] : []), limit + 1]
      )
    ).rows;
    const taken = rows.slice(0, limit);
    for (const row of taken)
      await this.engine.query('DELETE FROM device_signals WHERE owner_id=? AND id=?', [
        ownerId,
        String(row['id'])
      ]);
    return {
      more: rows.length > limit,
      signals: taken.map((row) => ({
        ref: String(row['id']),
        source: String(row['source']) as MobileDeviceSignalSource,
        at: new Date(String(row['at'])).toISOString(),
        record: (typeof row['record'] === 'string'
          ? JSON.parse(row['record'])
          : row['record']) as Record<string, unknown>
      }))
    };
  }
}
