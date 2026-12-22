import { serviceAddress, withoutVerificationCode } from './device-messages.js';
import type { MobileDeviceSignalSource } from '@keeco/contracts/mobile-device';
import { newEntityId } from '@keeco/ids';
import { defineTable, type StorageEngine } from '@keeco/storage/driver';
import { DeviceScopeStore, forgetSource, signalLock } from './device-scopes.js';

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

/** Taking a signal removes the inbox copy. A task that used it has separate retention. */
export class DeviceSignalStore {
  constructor(private readonly engine: StorageEngine) {}

  private async writeIfCurrent<T>(
    ownerId: string,
    isCurrent: (() => boolean) | undefined,
    expired: T,
    write: (tx: Pick<StorageEngine, 'query'>) => Promise<T>
  ): Promise<T> {
    if (!isCurrent) return write(this.engine);
    return this.engine.transact(async (tx) => {
      await tx.lock(signalLock(ownerId));
      return isCurrent() ? write(tx) : expired;
    });
  }

  /** Only a matching system grant may reuse the inbox after reopening the host.
   * The reserved domain is outside the personal scope read/write vocabulary. */
  async reconcileGrant(
    ownerId: string,
    source: MobileDeviceSignalSource,
    generation: string | undefined
  ): Promise<void> {
    const domain = 'signal-grant:' + source;
    await this.engine.transact(async (tx) => {
      await tx.lock(signalLock(ownerId));
      const row = (
        await tx.query('SELECT scope FROM device_scopes WHERE owner_id=? AND domain=?', [
          ownerId,
          domain
        ])
      ).rows[0];
      const saved = row?.['scope'];
      const prior: unknown = typeof saved === 'string' ? JSON.parse(saved) : saved;
      if (
        generation &&
        prior &&
        typeof prior === 'object' &&
        'generation' in prior &&
        prior.generation === generation
      )
        return;
      await forgetSource(tx, ownerId, source);
      if (generation)
        await tx.query(
          `INSERT INTO device_scopes(owner_id,domain,scope,updated_at) VALUES (?,?,?,?)
           ON CONFLICT(owner_id,domain) DO UPDATE SET scope=excluded.scope,updated_at=excluded.updated_at`,
          [ownerId, domain, JSON.stringify({ generation }), await tx.now()]
        );
      else if (row)
        await tx.query('DELETE FROM device_scopes WHERE owner_id=? AND domain=?', [
          ownerId,
          domain
        ]);
    });
  }

  async seen(ownerId: string, source: MobileDeviceSignalSource): Promise<number | undefined> {
    const row = (
      await this.engine.query(
        'SELECT seen_at FROM device_signal_cursors WHERE owner_id=? AND source=?',
        [ownerId, source]
      )
    ).rows[0];
    return row ? Date.parse(String(row['seen_at'])) : undefined;
  }

  async advance(
    ownerId: string,
    source: MobileDeviceSignalSource,
    at: number,
    isCurrent?: () => boolean
  ): Promise<void> {
    return this.writeIfCurrent<void>(ownerId, isCurrent, undefined, async (tx) => {
      await tx.query(
        `INSERT INTO device_signal_cursors(owner_id,source,seen_at) VALUES (?,?,?)
         ON CONFLICT(owner_id,source) DO UPDATE SET seen_at=excluded.seen_at`,
        [ownerId, source, new Date(at).toISOString()]
      );
    });
  }

  /** A resumed subscription must never backfill a period without independent authorization. */
  async pause(ownerId: string, source: MobileDeviceSignalSource): Promise<void> {
    await this.engine.query('DELETE FROM device_signal_cursors WHERE owner_id=? AND source=?', [
      ownerId,
      source
    ]);
  }

  async forget(ownerId: string, source: MobileDeviceSignalSource): Promise<void> {
    await this.engine.transact(async (tx) => {
      await tx.lock(signalLock(ownerId));
      await forgetSource(tx, ownerId, source);
    });
  }

  /** False when this record is already waiting. */
  async add(
    ownerId: string,
    source: MobileDeviceSignalSource,
    externalRef: string,
    at: string,
    record: Record<string, unknown>,
    isCurrent?: () => boolean
  ): Promise<boolean> {
    return this.writeIfCurrent(ownerId, isCurrent, false, async (tx) => {
      const added = await tx.query(
        `INSERT INTO device_signals(owner_id,id,source,external_ref,at,record) VALUES (?,?,?,?,?,?)
         ON CONFLICT(owner_id,source,external_ref) DO NOTHING RETURNING id`,
        [ownerId, newEntityId(), source, externalRef, at, JSON.stringify(record)]
      );
      return added.rows.length > 0;
    });
  }

  async prune(ownerId: string, now: number): Promise<void> {
    await this.engine.query(
      'DELETE FROM device_signals WHERE owner_id=? AND julianday(at)<julianday(?)',
      [ownerId, new Date(now - DAYS * 86400000).toISOString()]
    );
    await this.engine.query(
      `DELETE FROM device_signals WHERE owner_id=? AND id NOT IN
       (SELECT id FROM device_signals WHERE owner_id=? ORDER BY julianday(at) DESC, id DESC LIMIT ${KEPT})`,
      [ownerId, ownerId]
    );
  }

  async take(
    ownerId: string,
    sources: readonly MobileDeviceSignalSource[],
    limit: number,
    isCurrent?: () => boolean,
    now = Date.now()
  ): Promise<{ signals: DeviceSignalRow[]; more: boolean }> {
    return this.engine.transact(async (tx) => {
      await tx.lock(signalLock(ownerId));
      if (isCurrent && !isCurrent()) throw new Error('device_scope_changed');
      if (!sources.length) return { signals: [], more: false };
      // Filter before paging. Android supplies timestamps in the phone's local UTC offset,
      // so comparing their text with a UTC cutoff would keep some out-of-range messages.
      const scopes = new DeviceScopeStore(tx);
      for (const source of new Set(sources)) {
        const scope = await scopes.read(ownerId, source);
        if (source === 'sms' && scope.serviceOnly) {
          // Pending messages may predate the current service-address policy.
          const queued = await tx.query(
            "SELECT id,json_extract(record,'$.number') AS sender FROM device_signals WHERE owner_id=? AND source=?",
            [ownerId, source]
          );
          for (const row of queued.rows)
            if (!serviceAddress(row['sender']))
              await tx.query('DELETE FROM device_signals WHERE owner_id=? AND id=?', [
                ownerId,
                String(row['id'])
              ]);
        }
        if (source === 'notifications') {
          const apps = Array.isArray(scope.apps) ? scope.apps : [];
          if (!apps.length) await forgetSource(tx, ownerId, source);
          else
            await tx.query(
              `DELETE FROM device_signals WHERE owner_id=? AND source=?
              AND (json_type(record,'$.app') IS NOT 'text'
                OR json_extract(record,'$.app') NOT IN (${apps.map(() => '?').join(',')}))`,
              [ownerId, source, ...apps]
            );
        } else if (typeof scope.days === 'number') {
          await tx.query(
            `DELETE FROM device_signals WHERE owner_id=? AND source=?
             AND (julianday(at) IS NULL OR julianday(at)<julianday(?))`,
            [ownerId, source, new Date(now - scope.days * 86400000).toISOString()]
          );
        }
      }
      const rows = (
        await tx.query(
          `SELECT id,source,at,record FROM device_signals
         WHERE owner_id=? AND source IN (${sources.map(() => '?').join(',')})
         ORDER BY julianday(at),id LIMIT ?`,
          [ownerId, ...sources, limit + 1]
        )
      ).rows;
      const taken = rows.slice(0, limit);
      if (taken.length)
        await tx.query(
          `DELETE FROM device_signals WHERE owner_id=? AND id IN (${taken.map(() => '?').join(',')})`,
          [ownerId, ...taken.map((row) => String(row['id']))]
        );
      if (isCurrent && !isCurrent()) throw new Error('device_scope_changed');
      return {
        more: rows.length > limit,
        signals: taken.map((row) => ({
          ref: String(row['id']),
          source: String(row['source']) as MobileDeviceSignalSource,
          at: new Date(String(row['at'])).toISOString(),
          record: withoutVerificationCode(
            (typeof row['record'] === 'string'
              ? JSON.parse(row['record'])
              : row['record']) as Record<string, unknown>
          )
        }))
      };
    });
  }
}
