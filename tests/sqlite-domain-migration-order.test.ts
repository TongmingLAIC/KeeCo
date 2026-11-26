import { expect, it, vi } from 'vitest';
import { applyDomainMigrations } from '../packages/storage/src/domain-migrations.js';

it.each([3, 1])(
  'rejects a noncontiguous declaration ending in %d before any migration',
  async (version) => {
    const database = {
      query: vi.fn(async () => ({ rows: [] })),
      migrate: vi.fn(async () => {})
    };
    await expect(
      applyDomainMigrations(database, 'domain', [
        { version: 1, statements: [{ sql: 'SELECT 1' }] },
        { version, statements: [{ sql: 'SELECT 2' }] }
      ])
    ).rejects.toMatchObject({ code: 'sqlite_domain_migration_gap' });
    expect(database.migrate).not.toHaveBeenCalled();
  }
);
