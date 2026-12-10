import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import type { Asset } from '@keeco/branding';
import { openSqliteLoginHostStore } from '../apps/api/src/storage/login-host-store.js';
import { openSqliteBranding } from '../apps/api/src/storage/branding-store.js';

it('reopens migrations, retains OAuth host identity and atomically publishes large branding assets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-management-restart-'));
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(directory, 'data.sqlite'));
    let hosts = await openSqliteLoginHostStore(db);
    const original = newEntityId(),
      replacement = newEntityId();
    await hosts.within((tx) =>
      tx.insert({ id: original, hostname: 'local.example', is_default: true })
    );
    expect(await hosts.resolveOAuthHostAlias('local')).toBe(original);
    let branding = await openSqliteBranding(db);
    const content = new Uint8Array(3 * 1024 * 1024).fill(42);
    const asset: Asset = {
      slot: 'login_background',
      content,
      contentType: 'image/png',
      byteSize: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
      revision: 1,
      updatedAt: new Date()
    };
    const audit = {
      tenantId: '',
      actorUserId: newEntityId(),
      action: 'branding.asset.update' as const,
      resourceType: 'platform_branding' as const,
      resourceId: original,
      ipAddress: '127.0.0.1',
      userAgent: 'storage-contract',
      payload: { slot: 'login_background' },
      at: new Date()
    };
    await branding.within(async (tx) => {
      await branding.putAsset(original, asset, audit.actorUserId, tx);
      await branding.record(audit, tx);
    });
    expect(
      createHash('sha256')
        .update((await branding.getAsset(original, 'login_background')).content)
        .digest('hex')
    ).toBe(asset.sha256);
    await expect(
      branding.within(async (tx) => {
        await branding.putAsset(
          original,
          {
            ...asset,
            content: new Uint8Array([7]),
            byteSize: 1,
            sha256: createHash('sha256')
              .update(new Uint8Array([7]))
              .digest('hex')
          },
          newEntityId(),
          tx
        );
        await branding.updateProfile(
          original,
          { ...(await branding.getProfile(original, tx)), companyName: 'Must roll back' },
          newEntityId(),
          tx
        );
        await branding.record({ ...audit, action: 'branding.profile.update' }, tx);
        throw Error('abort');
      })
    ).rejects.toThrow('abort');
    expect((await branding.getProfile(original)).companyName).toBe('KeeCo');
    const auditRows = (await db.query('SELECT id FROM branding_audit_log')).rows;
    expect(auditRows).toEqual([
      {
        id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        )
      }
    ]);
    expect(
      createHash('sha256')
        .update((await branding.getAsset(original, 'login_background')).content)
        .digest('hex')
    ).toBe(asset.sha256);
    await hosts.within(async (tx) => {
      await tx.clearDefaults();
      await tx.insert({ id: replacement, hostname: 'replacement.example', is_default: true });
    });
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'data.sqlite'));
    hosts = await openSqliteLoginHostStore(db);
    branding = await openSqliteBranding(db);
    expect(await hosts.resolveOAuthHostAlias('local')).toBe(original);
    expect((await hosts.list()).find((row) => row.is_default)?.id).toBe(replacement);
    expect(
      createHash('sha256')
        .update((await branding.getAsset(original, 'login_background')).content)
        .digest('hex')
    ).toBe(asset.sha256);
    expect((await branding.getAsset(original, 'login_background')).revision).toBe(1);
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
