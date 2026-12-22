import {
  mobileDeviceScopeDefaults,
  mobileDeviceScopes,
  type MobileDeviceScoped,
  type MobileDeviceSignalSource
} from '@keeco/contracts/mobile-device';
import { isEntityId, newEntityId } from '@keeco/ids';
import { defineTable, type StorageEngine } from '@keeco/storage/driver';
import { DeviceAccessLog, type DeviceOperation } from './device-access-log.js';

export const deviceScopesTable = defineTable({
  name: 'device_scopes',
  columns: {
    owner_id: { type: 'text' },
    domain: { type: 'text' },
    scope: { type: 'json' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['owner_id', 'domain']]
});

export const signalLock = (ownerId: string) => 'device-signals/' + ownerId;

export async function forgetSource(
  tx: Pick<StorageEngine, 'query'>,
  ownerId: string,
  source: MobileDeviceSignalSource
) {
  await tx.query('DELETE FROM device_signal_cursors WHERE owner_id=? AND source=?', [
    ownerId,
    source
  ]);
  await tx.query('DELETE FROM device_signals WHERE owner_id=? AND source=?', [ownerId, source]);
}

const selection = (values: unknown) => new Set(Array.isArray(values) ? values : []);
type SelectionDomain = 'calendar' | 'notifications';
const versionDomain = (domain: SelectionDomain) => 'scope-version:' + domain;

/** The audit trail never contains application, calendar or model identifiers. */
export function scopeSummary(
  domain: MobileDeviceScoped,
  scope: Record<string, unknown>
): {
  domain: MobileDeviceScoped;
  selectedCount?: number | 'all';
  approximate?: boolean;
  serviceOnly?: boolean;
  subscribed?: boolean;
  days?: number;
} {
  switch (domain) {
    case 'calendar':
    case 'recipients': {
      const selected = domain === 'calendar' ? scope.calendars : scope.models;
      return { domain, selectedCount: selected === undefined ? 'all' : selection(selected).size };
    }
    case 'location':
      return { domain, approximate: scope.approximate === true };
    case 'notifications':
      return {
        domain,
        selectedCount: selection(scope.apps).size,
        subscribed: scope.subscribed === true
      };
    case 'calls':
    case 'sms':
      return {
        domain,
        ...(typeof scope.days === 'number' ? { days: scope.days } : {}),
        ...(domain === 'sms' ? { serviceOnly: scope.serviceOnly === true } : {}),
        subscribed: scope.subscribed === true
      };
  }
}

function invalidatesQueue(
  domain: 'sms' | 'calls' | 'notifications',
  previous: Record<string, unknown>,
  next: Record<string, unknown>
) {
  if ((previous.subscribed === true) !== (next.subscribed === true)) return true;
  if (domain === 'notifications') {
    const before = selection(previous.apps);
    const after = selection(next.apps);
    return before.size !== after.size || [...after].some((app) => !before.has(app));
  }
  return (
    (domain === 'sms' && (previous.serviceOnly === true) !== (next.serviceOnly === true)) ||
    (typeof next.days === 'number' &&
      (typeof previous.days !== 'number' || next.days < previous.days))
  );
}

/** What each account lets a device domain read. A domain nobody has set reads within its default. */
export class DeviceScopeStore {
  constructor(private readonly engine: Pick<StorageEngine, 'query' | 'transact'>) {}

  async read(ownerId: string, domain: MobileDeviceScoped): Promise<Record<string, unknown>> {
    const row = (
      await this.engine.query('SELECT scope FROM device_scopes WHERE owner_id=? AND domain=?', [
        ownerId,
        domain
      ])
    ).rows[0];
    return mobileDeviceScopes[domain].parse(
      row
        ? typeof row['scope'] === 'string'
          ? JSON.parse(row['scope'])
          : row['scope']
        : mobileDeviceScopeDefaults[domain]
    );
  }

  /** Bind the exact selection, including a default or pre-upgrade scope. A
   * count cannot distinguish two different selections of the same size. */
  async readSelection(ownerId: string, domain: SelectionDomain) {
    return this.engine.transact(async (tx) => {
      await tx.lock(signalLock(ownerId));
      const limits = await new DeviceScopeStore(tx).read(ownerId, domain);
      const key = versionDomain(domain);
      const saved = (
        await tx.query('SELECT scope FROM device_scopes WHERE owner_id=? AND domain=?', [
          ownerId,
          key
        ])
      ).rows[0];
      if (saved) {
        const raw = saved['scope'];
        const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (
          !value ||
          typeof value !== 'object' ||
          !('version' in value) ||
          !isEntityId(value.version)
        )
          throw new Error('device_scope_unavailable');
        return { limits, version: value.version };
      }
      const version = newEntityId();
      await tx.query(
        'INSERT INTO device_scopes(owner_id,domain,scope,updated_at) VALUES (?,?,?,?)',
        [ownerId, key, JSON.stringify({ version }), await tx.now()]
      );
      return { limits, version };
    });
  }

  async write(
    ownerId: string,
    domain: MobileDeviceScoped,
    scope: Record<string, unknown>,
    at: Date,
    change?: { operation: DeviceOperation }
  ): Promise<void> {
    const next = mobileDeviceScopes[domain].parse(scope);
    const saved = await this.engine.transact(async (tx) => {
      await tx.lock(signalLock(ownerId));
      const previous = await new DeviceScopeStore(tx).read(ownerId, domain);
      await tx.query(
        `INSERT INTO device_scopes(owner_id,domain,scope,updated_at) VALUES (?,?,?,?)
         ON CONFLICT(owner_id,domain) DO UPDATE SET scope=excluded.scope,updated_at=excluded.updated_at`,
        [ownerId, domain, JSON.stringify(next), at.toISOString()]
      );
      // Restoring an earlier list must never bring back its readback authority.
      if (domain === 'calendar' || domain === 'notifications')
        await tx.query('DELETE FROM device_scopes WHERE owner_id=? AND domain=?', [
          ownerId,
          versionDomain(domain)
        ]);
      if (
        (domain === 'sms' || domain === 'calls' || domain === 'notifications') &&
        invalidatesQueue(domain, previous, next)
      )
        await forgetSource(tx, ownerId, domain);
      if (!change) return;
      const summary = { ...scopeSummary(domain, next), previous: scopeSummary(domain, previous) };
      await new DeviceAccessLog(tx).add(ownerId, { ...change.operation, scope: summary }, at);
      return summary;
    });
    if (change && saved) change.operation.scope = saved;
  }
}
