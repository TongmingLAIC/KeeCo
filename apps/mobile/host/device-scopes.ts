import {
  mobileDeviceScopeDefaults,
  mobileDeviceScopes,
  type MobileDeviceScoped
} from '@keeco/contracts/mobile-device';
import { defineTable, type StorageEngine } from '@keeco/storage/driver';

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

/** What each account lets a device domain read. A domain nobody has set reads within its default. */
export class DeviceScopeStore {
  constructor(private readonly engine: StorageEngine) {}

  async read(ownerId: string, domain: MobileDeviceScoped): Promise<Record<string, unknown>> {
    const row = (
      await this.engine.query('SELECT scope FROM device_scopes WHERE owner_id=? AND domain=?', [
        ownerId,
        domain
      ])
    ).rows[0];
    return mobileDeviceScopes[domain].parse(
      row ? JSON.parse(String(row['scope'])) : mobileDeviceScopeDefaults[domain]
    );
  }

  async write(
    ownerId: string,
    domain: MobileDeviceScoped,
    scope: Record<string, unknown>,
    at: Date
  ): Promise<void> {
    await this.engine.query(
      `INSERT INTO device_scopes(owner_id,domain,scope,updated_at) VALUES (?,?,?,?)
       ON CONFLICT(owner_id,domain) DO UPDATE SET scope=excluded.scope,updated_at=excluded.updated_at`,
      [ownerId, domain, JSON.stringify(mobileDeviceScopes[domain].parse(scope)), at.toISOString()]
    );
  }
}
