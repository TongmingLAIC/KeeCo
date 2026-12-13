import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import {
  openSqliteDelegationOutboxStore,
  type SqlDelegationOutboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import {
  openSqliteDelegationUsageStore,
  type SqlDelegationUsageStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-usage-store.js';

/**
 * A05-reported restart defect, pinned: the three delegation stores share the
 * ONE 'delegations' domain (inbox v1 → outbox v2 → usage v3), and the driver
 * refuses a migrate() whose version is behind the recorded one
 * (`sqlite_domain_schema_newer_than_runtime`) — so unconditional migrate
 * calls made every second boot of a desktop owner throw at initialize. The
 * stores now gate their step on the recorded version (the same discipline
 * A03 applied to the sessions/sync stores and identity before them); equal
 * versions still re-run as the driver's checksum-verifying no-op.
 *
 * The composition order (local-entry: inbox → outbox → usage) is load-
 * bearing on a FRESH database — the driver's `sqlite_domain_migration_gap`
 * guard keeps a v3-first boot honest — and is pinned here too.
 *
 * Source only; executed by A05 in the isolated gate.
 */

let directory: string;

const boot = async (
  file: string
): Promise<{
  inbox: () => Promise<SqlDelegationInboxStore>;
  outbox: () => Promise<SqlDelegationOutboxStore>;
  usage: () => Promise<SqlDelegationUsageStore>;
  database: SqliteDatabase;
  recordedVersion: () => Promise<number>;
}> => {
  const database = await SqliteDatabase.open(join(directory, file));
  const inbox = () => openSqliteDelegationInboxStore(database);
  const outbox = () => openSqliteDelegationOutboxStore(database);
  const usage = () => openSqliteDelegationUsageStore(database);
  return {
    inbox,
    outbox,
    usage,
    database,
    recordedVersion: async () => {
      const rows = await database.query(
        'SELECT version FROM keeco_schema_versions WHERE domain=?',
        ['delegations']
      );
      return Number(rows.rows[0]?.['version'] ?? 0);
    }
  };
};

describe('delegation domain migrations restart safely (A05 defect fix)', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-restart-'));
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('second boot of the same owner re-initializes all three stores without throwing', async () => {
    // Boot 1: fresh database, composition order applies the chain.
    const first = await boot('restart.db');
    try {
      await first.inbox();
      await (await first.outbox()).initialize();
      await (await first.usage()).initialize();
      expect(await first.recordedVersion()).toBe(4);
    } finally {
      await first.database.close();
    }
    // Boot 2: recorded version is 4; the v1 inbox step is now BEHIND it and
    // used to throw sqlite_domain_schema_newer_than_runtime here, failing
    // the whole local entry at initialize.
    const second = await boot('restart.db');
    try {
      await second.inbox();
      await (await second.outbox()).initialize();
      // v4 === recorded 4 re-runs as the checksum-verifying no-op.
      await (await second.usage()).initialize();
      expect(await second.recordedVersion()).toBe(4);
    } finally {
      await second.database.close();
    }
  });

  it('a fresh database that initializes usage first still fails honestly (gap guard pins the order)', async () => {
    const owner = await boot('gap.db');
    try {
      // The driver's own guard, not a store-side check: v3 before v1/v2 is a
      // composition bug the domain refuses to paper over.
      await expect(owner.usage()).rejects.toMatchObject({
        name: 'SqliteOwnerError',
        message: expect.stringContaining('sqlite_domain_migration_gap')
      });
      expect(await owner.recordedVersion()).toBe(0);
    } finally {
      await owner.database.close();
    }
  });
});
