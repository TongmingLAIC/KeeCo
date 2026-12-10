// Actual SQLite installation and policy fences. The host is a protocol fixture; no model runs.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import { appStoreApplicationPolicy } from '../apps/api/src/plugin-resource-application-policy.js';
import { testHost, testScope, testReceipt } from './helpers/app-store-preparation.js';

async function fixture(lifetime = true) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-application-policy-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const catalog = await openSqliteAppStoreCatalog(db),
      installations = await openSqliteAppStoreInstallations(db);
    const owner = { kind: 'local-owner' as const, id: newEntityId() },
      source = newEntityId();
    const item = await catalog.createItem(owner, {
      kind: 'skill',
      name: 'protocol',
      summary: '',
      publisherName: 'fixture',
      visibility: 'owner'
    });
    const version = await catalog.appendVersion(owner, item.id, {
      label: '1',
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifest: { schemaVersion: 1, hosts: ['desktop'], capabilities: [], permissions: [] }
    });
    await catalog.publish(owner, item.id, version.id, 0);
    const plan = await installations.createPlan(
      owner,
      {
        itemId: item.id,
        versionId: version.id,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: []
      },
      testHost
    );
    const commit = await installations.commit(owner, plan.id, newEntityId());
    const preparationScope = await testScope(installations, owner),
      claim = await installations.claimPreparation(30_000, preparationScope);
    expect(
      await installations.completePreparation(
        claim!.id,
        claim!.attempt,
        testReceipt(claim, { kind: 'content', reference: version.artifactDigest }),
        preparationScope
      )
    ).toBe(true);
    await db.query(
      'CREATE TABLE test_policy_grants(source TEXT PRIMARY KEY,allowed INTEGER NOT NULL)'
    );
    await db.query('INSERT INTO test_policy_grants VALUES(?,1)', [source]);
    let active = true,
      admissions = 0,
      checks = 0;
    let host = {
      admitted: async () => {
        admissions++;
        if (!active) return null;
        const installation = (await installations.get(owner, commit.installation.id))!;
        return {
          installation,
          scope: await testScope(installations, owner),
          ...(lifetime
            ? {
                assertLive: async () => {
                  if (!active) throw new Error('host_stopped');
                }
              }
            : {})
        };
      }
    };
    const policy = appStoreApplicationPolicy({
      db,
      installations,
      host: () => host,
      unavailable: () => new Error('host_unavailable'),
      permissions: {
        withApplicationPolicy: async (who, _capability, task) => {
          checks++;
          if (
            who !== source ||
            (await db.query('SELECT allowed FROM test_policy_grants WHERE source=?', [source]))
              .rows[0]?.allowed !== 1
          )
            throw new Error('permission_denied');
          return db.withCommitGuard(
            [
              {
                sql: 'SELECT 1 FROM test_policy_grants WHERE source=? AND allowed=1',
                params: [source],
                expectRows: 1,
                beforeCommit: true
              }
            ],
            task
          );
        }
      }
    });
    const withUse = <T>(task: () => Promise<T>, who = source) =>
      policy.withApplicationPolicy(who, 'projects.files.read', task);
    return {
      db,
      withUse,
      source,
      counts: () => ({ admissions, checks }),
      stop: () => {
        active = false;
      },
      replace: () => {
        host = { ...host };
      },
      revoke: () => db.query('UPDATE test_policy_grants SET allowed=0'),
      revokeVersion: async () => {
        await catalog.revokeVersion(
          owner,
          item.id,
          version.id,
          (await catalog.getItem(owner, item.id))!.head.revision
        );
        expect((await catalog.getVersion(owner, item.id, version.id))?.revokedAt).toBeTruthy();
      },
      close: async () => {
        await db.close();
        await rm(root, { recursive: true, force: true });
      }
    };
  } catch (error) {
    await db.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

it.each([true, false])(
  'retains every policy check while reusing only a lifetime-bound SQL fence (%s)',
  async (lifetime) => {
    const f = await fixture(lifetime);
    try {
      expect(await f.withUse(() => f.withUse(async () => 'read'))).toBe('read');
      expect(f.counts()).toEqual({ admissions: lifetime ? 1 : 2, checks: 2 });
      await expect(f.withUse(() => f.withUse(async () => 'leak', newEntityId()))).rejects.toThrow(
        'permission_denied'
      );
    } finally {
      await f.close();
    }
  }
);

it.each(['policy', 'version', 'stop', 'replace'] as const)(
  'refuses the final read after %s changes during an await',
  async (change) => {
    const f = await fixture();
    try {
      let release!: () => void;
      const changed = new Promise<void>((resolve) => {
        release = resolve;
      }).then(async () => {
        if (change === 'policy') await f.revoke();
        if (change === 'version') await f.revokeVersion();
        if (change === 'stop') f.stop();
        if (change === 'replace') f.replace();
      });
      const denied = expect(
        f.withUse(async () => {
          await f.withUse(async () => 'original');
          release();
          await changed;
          return 'must not disclose';
        })
      ).rejects.toThrow();
      await expect(changed).resolves.toBeUndefined();
      await denied;
    } finally {
      await f.close();
    }
  }
);

it('does not let a detached child reuse a closed installation scope', async () => {
  const f = await fixture();
  try {
    let release!: () => void, detached!: Promise<unknown>;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await f.withUse(async () => {
      detached = gate.then(() => f.withUse(async () => 'late'));
    });
    const denied = expect(detached).rejects.toThrow('host_unavailable');
    release();
    await denied;
    expect(await f.withUse(async () => 'fresh')).toBe('fresh');
  } finally {
    await f.close();
  }
});
