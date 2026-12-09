import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from '../helpers/bounded-test-database.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { hashSessionToken } from '@keeco/identity';
import { buildApp } from '../../apps/api/src/app.js';

/**
 * The block ↔ credential linkage as ONE real composition chain (2026-10-16
 * cross-session directive: node-management revocation and the credential
 * linkage must be real code, not a WP08/WP11 deferral):
 *
 *   pairing consume → bindLoginDevice (device row keyed hash(deviceId))
 *   → owner blocks that login device
 *   → the paired node credential is revoked in the SAME request
 *   → re-pairing the same deviceId is REFUSED (device_blocked) and the
 *     fresh credential is revoked, not silently live behind a failed bind
 *   → a different device still pairs (the block is per-device)
 *
 * Pure control plane — no browser is launched; PG-gated like the other
 * interaction suites (one-shot schema + full migrations).
 */

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

interface NodeView {
  nodeId: string;
  revokedAt: number | null;
  revocationReason: string | null;
}

describePg('blocking a login device revokes and refuses its paired node credentials', () => {
  it('pairs, blocks, verifies the credential dies and re-pairing is refused', async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw Error('Integration database is not configured');
    const schema = 'node_block_link_' + randomBytes(6).toString('hex');
    const database = boundedTestDatabase(config.database, schema);
    const pool = createPool(database, () => {});
    const launchRoot = mkdtempSync(resolve(tmpdir(), 'keeco-node-block-link-'));
    const artifactsDirectory = mkdtempSync(resolve(tmpdir(), 'keeco-node-block-artifacts-'));
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory: artifactsDirectory },
          identity: { cookieName: 'keeco_' + schema },
          browserUse: { launchRoot },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          logging: { level: 'silent' }
        })
      );
      const app = api.app;

      const registered = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'block-link@example.test', password: 'Block-link-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const cookies = registered.headers['set-cookie'];
      const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!;
      const headers = { cookie };

      // 1. Pair a node under an explicit deviceId (the device-domain key).
      const deviceId = newEntityId();
      const issued = await app.inject({
        method: 'POST',
        url: '/api/v1/interactions/node-pairings',
        headers,
        payload: { kinds: ['browser'], providers: ['playwright'], deviceId }
      });
      expect(issued.statusCode, issued.body).toBe(201);
      const nodeId = newEntityId();
      const consumed = await app.inject({
        method: 'POST',
        url: '/api/v1/interactions/node-pairings/consume',
        payload: { code: issued.json().code, nodeId }
      });
      expect(consumed.statusCode, consumed.body).toBe(200);
      const nodes = async () =>
        (
          (await app.inject({ method: 'GET', url: '/api/v1/interactions/nodes', headers })).json()
            .nodes as NodeView[]
        ).slice();
      expect((await nodes()).find((node) => node.nodeId === nodeId)?.revokedAt).toBeNull();

      // The pairing bound a login-device row keyed hash(deviceId).
      const deviceKeyHash = hashSessionToken(deviceId);
      const deviceRow = (
        await pool.query<{ id: string }>(
          'SELECT id FROM identity_login_devices WHERE key_hash=$1',
          [deviceKeyHash]
        )
      ).rows[0];
      expect(deviceRow, 'consume must bind the node into the account device domain').toBeDefined();

      // 2. Block that device — the paired credential dies in the same request.
      const blocked = await app.inject({
        method: 'POST',
        url: `/api/v1/account/devices/${deviceRow!.id}`,
        headers,
        payload: { action: 'block' }
      });
      expect(blocked.statusCode, blocked.body).toBe(200);
      const entry = (await nodes()).find((node) => node.nodeId === nodeId);
      expect(
        entry?.revokedAt,
        'blocking the device must revoke its paired credential'
      ).not.toBeNull();
      expect(entry?.revocationReason).toBe('device_blocked');

      // 3. Re-pairing the SAME deviceId is refused — and the fresh credential
      //    is revoked, not silently live behind a failed device bind.
      const reIssued = await app.inject({
        method: 'POST',
        url: '/api/v1/interactions/node-pairings',
        headers,
        payload: { kinds: ['browser'], providers: ['playwright'], deviceId }
      });
      expect(reIssued.statusCode, reIssued.body).toBe(201);
      const secondNodeId = newEntityId();
      const reConsumed = await app.inject({
        method: 'POST',
        url: '/api/v1/interactions/node-pairings/consume',
        payload: { code: reIssued.json().code, nodeId: secondNodeId }
      });
      expect(reConsumed.statusCode).toBe(403);
      expect(reConsumed.json().error.code).toBe('device_blocked');
      const refused = (await nodes()).find((node) => node.nodeId === secondNodeId);
      expect(refused?.revokedAt, 'the refused pairing leaves no live credential').not.toBeNull();
      expect(refused?.revocationReason).toBe('device_blocked');

      // 4. Control: a DIFFERENT device still pairs — the block is per-device.
      const otherDevice = newEntityId();
      const otherIssued = await app.inject({
        method: 'POST',
        url: '/api/v1/interactions/node-pairings',
        headers,
        payload: { kinds: ['browser'], providers: ['playwright'], deviceId: otherDevice }
      });
      expect(otherIssued.statusCode).toBe(201);
      const otherNodeId = newEntityId();
      const otherConsumed = await app.inject({
        method: 'POST',
        url: '/api/v1/interactions/node-pairings/consume',
        payload: { code: otherIssued.json().code, nodeId: otherNodeId }
      });
      expect(otherConsumed.statusCode, otherConsumed.body).toBe(200);
      expect((await nodes()).find((node) => node.nodeId === otherNodeId)?.revokedAt).toBeNull();

      // 5. Blocking a device with live-but-unpaired credentials behaves the
      //    same: 200, and its own pairing (if any) is revoked by the loop.
      const otherDeviceRow = (
        await pool.query<{ id: string }>(
          'SELECT id FROM identity_login_devices WHERE key_hash=$1',
          [hashSessionToken(otherDevice)]
        )
      ).rows[0]!;
      const otherBlocked = await app.inject({
        method: 'POST',
        url: `/api/v1/account/devices/${otherDeviceRow.id}`,
        headers,
        payload: { action: 'block' }
      });
      expect(otherBlocked.statusCode).toBe(200);
      expect((await nodes()).find((node) => node.nodeId === otherNodeId)?.revocationReason).toBe(
        'device_blocked'
      );
    } finally {
      if (api) await api.app.close().catch(() => undefined);
      await dropTestSchema(pool, schema).catch(() => undefined);
      await pool.end().catch(() => undefined);
      rmSync(launchRoot, { recursive: true, force: true });
      rmSync(artifactsDirectory, { recursive: true, force: true });
    }
  });
});
