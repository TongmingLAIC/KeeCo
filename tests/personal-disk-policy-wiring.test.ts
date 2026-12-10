import { randomBytes } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import { createServer } from 'node:net';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { SqliteDatabase } from '@keeco/storage';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';
import { createPersonalLocalRoot } from './helpers/personal-local.js';

/**
 * feat/disk-policy wiring (EC-08): the startup preflight tier must drive the
 * SQLite owner's write reservation at the real assembly point
 * (`beforeDatabaseMigrations` in local-entry), and stay 0/disabled on `ok`.
 * Tiers are forced deterministically through personal.diskPolicy — no test
 * depends on the actual free space of the volume running the suite.
 * Cold isolated boots over the minimal host harness (no warm template: the
 * template build needs symlink privileges some machines lack); serialized
 * with the other host-boot suites.
 */

const MIB = 1024 * 1024;
const RESERVATION_MAX = 256 * MIB;

function spyWriteReservation() {
  return vi.spyOn(SqliteDatabase.prototype, 'setWriteReservation');
}

/** Records escalated/warned preflight lines only, silencing the console. */
function spyDiskLogs() {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const diskLines = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.filter((args: unknown[]) => String(args[0]).includes('disk headroom'));
  return { error, warn, diskLines };
}

function fakeHostKey(id: string) {
  const key = randomBytes(32);
  return {
    id,
    state: async () => 'available' as const,
    current: async () => ({ keyId: id, key }),
    historical: async () => null,
    close: async () => {}
  };
}

async function openLoopbackOrigin(): Promise<string> {
  const socket = createServer();
  await new Promise<void>((done) => socket.listen(0, '127.0.0.1', done));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((done, reject) =>
    socket.close((error) => (error ? reject(error) : done()))
  );
  return `http://127.0.0.1:${port}`;
}

it(
  'critical tier escalates the startup log and sets the EC-08 write reservation',
  { timeout: 300_000 },
  async () => {
    // floor = ceiling = 2^52 bytes (~4 PiB, the largest safe-integer power of
    // two): the critical line lands at 2^50 — above any real volume, so the
    // tier is critical deterministically while the formula stays untouched.
    const tierFloorAndCeiling = 2 ** 52;
    const reservation = spyWriteReservation();
    const logs = spyDiskLogs();
    const root = await createPersonalLocalRoot('keeco-disk-policy-critical-');
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    try {
      // The boot itself resolving IS the advisory assertion: a critical tier
      // never blocks startup.
      const origin = await openLoopbackOrigin();
      host = await startPersonalLocal(
        configSchema.parse({
          server: { port: Number(new URL(origin).port) },
          personal: {
            dataRoot: root.data,
            diskPolicy: {
              minFreeFloorBytes: tierFloorAndCeiling,
              minFreeCeilingBytes: tierFloorAndCeiling
            }
          },
          artifacts: { directory: root.objects },
          identity: {
            mode: 'local-default',
            localOrigin: origin,
            cookieName: 'disk_policy_probe'
          },
          logging: { level: 'silent' }
        }),
        { hostKey: fakeHostKey('disk-policy-critical') }
      );
      expect(logs.diskLines(logs.error)).toHaveLength(1);
      expect(logs.diskLines(logs.error)[0]?.[0]).toContain('CRITICAL disk headroom');
      expect(logs.diskLines(logs.warn)).toHaveLength(0);
      // Exactly one reservation at the owner assembly point, capped by the
      // EC-08 formula (≤ 256 MiB and ≤ ⌊free/4⌋ of whatever the volume had).
      expect(reservation).toHaveBeenCalledTimes(1);
      const reserved = reservation.mock.calls[0]?.[0] ?? 0;
      expect(reserved).toBeGreaterThan(0);
      expect(reserved).toBeLessThanOrEqual(RESERVATION_MAX);
      const { bsize, bavail } = await statfs(root.root);
      expect(reserved).toBeLessThanOrEqual(Math.floor((Number(bsize) * Number(bavail)) / 4));
    } finally {
      reservation.mockRestore();
      logs.error.mockRestore();
      logs.warn.mockRestore();
      await host?.close().catch(() => undefined);
      await root.cleanup();
    }
  }
);

it(
  'ok tier boots silently on disk and never sets a write reservation',
  { timeout: 300_000 },
  async () => {
    // Floor of 1 KiB: minFreeBytes collapses to 2 × the tiny root size — ok on
    // any volume with more than a few MB free.
    const reservation = spyWriteReservation();
    const logs = spyDiskLogs();
    const root = await createPersonalLocalRoot('keeco-disk-policy-ok-');
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    try {
      const origin = await openLoopbackOrigin();
      host = await startPersonalLocal(
        configSchema.parse({
          server: { port: Number(new URL(origin).port) },
          personal: { dataRoot: root.data, diskPolicy: { minFreeFloorBytes: 1024 } },
          artifacts: { directory: root.objects },
          identity: {
            mode: 'local-default',
            localOrigin: origin,
            cookieName: 'disk_policy_probe'
          },
          logging: { level: 'silent' }
        }),
        { hostKey: fakeHostKey('disk-policy-ok') }
      );
      expect(logs.diskLines(logs.error)).toHaveLength(0);
      expect(logs.diskLines(logs.warn)).toHaveLength(0);
      expect(reservation).not.toHaveBeenCalled();
      // The owner stays fully admission-open: a plain mutating batch succeeds.
      const database = host.runtime.context.sqliteDatabase;
      await database.query('CREATE TABLE disk_policy_ok (key TEXT PRIMARY KEY)');
      await database.transaction([{ sql: "INSERT INTO disk_policy_ok VALUES ('admitted')" }]);
      expect(
        (await database.query('SELECT COUNT(*) AS n FROM disk_policy_ok')).rows[0]?.['n']
      ).toBe(1);
    } finally {
      reservation.mockRestore();
      logs.error.mockRestore();
      logs.warn.mockRestore();
      await host?.close().catch(() => undefined);
      await root.cleanup();
    }
  }
);
