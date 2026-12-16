import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { openSqliteAuthorizationAuditStore } from '@keeco/identity';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import { SqliteDatabase } from '@keeco/storage';
import { expect, it, vi } from 'vitest';
import {
  MemoryConsoleStore,
  type MemoryConsoleBinding
} from '../apps/api/src/memory-library-console-store.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

it('separates the console bearer by owner and approval with audited use and revision-fenced offline revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-console-grant-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const credentials = await openSqliteCredentialStore(db, box);
    const audit = await openSqliteAuthorizationAuditStore(db);
    const store = new MemoryConsoleStore(credentials, async () => box, audit);
    const binding: MemoryConsoleBinding = {
      tenantId: newEntityId(),
      accountId: newEntityId(),
      userId: newEntityId(),
      installationId: newEntityId(),
      source: 'http-session',
      workspaceId: newEntityId(),
      componentId: 'memory',
      packageDigest: 'package',
      controlVersion: 1,
      approvalId: newEntityId(),
      approvalDigest: 'approval',
      approvalRevision: 1
    };
    const target = {
      url: 'https://isolated.test/admin/graph',
      workspace: 'isolated',
      addresses: ['192.0.2.1'],
      allowPrivateNetwork: false
    };
    const grant = { ...target, bearer: 'test-only-console-bearer' };
    const decrypt = vi.spyOn(box, 'decrypt');
    await expect(store.save(binding, 0, grant)).resolves.toEqual({
      revision: 1,
      stored: true,
      grant: target
    });
    const [entry] = await credentials.listRecords(binding.tenantId);
    const payload = await credentials.readRecord(binding.tenantId, entry!.key);
    expect(JSON.stringify(payload)).not.toContain(grant.bearer);
    const sealed = (payload as { grant: { sealedBearer: string } }).grant.sealedBearer;
    expect(
      JSON.stringify((await db.query('SELECT sealed_payload FROM credential_records')).rows)
    ).not.toContain(grant.bearer);
    const reopened = new MemoryConsoleStore(credentials, async () => box, audit);
    expect(await reopened.status(binding)).toEqual({ revision: 1, stored: true, grant: target });
    for (const update of [
      { controlVersion: 2 },
      { approvalRevision: 2 },
      { approvalDigest: 're-registered' },
      { componentId: 'replacement' },
      { packageDigest: 'new' }
    ]) {
      const changed = { ...binding, ...update };
      expect(await reopened.status(changed)).toEqual({ revision: 1, stored: true, grant: null });
      expect(await reopened.read(changed, 1)).toEqual({ revision: 1, grant: null });
    }
    for (const update of [
      { accountId: newEntityId() },
      { tenantId: newEntityId() },
      { workspaceId: newEntityId() },
      { installationId: newEntityId() },
      { source: 'trusted-local' as const }
    ]) {
      expect(await store.ownerStatus({ ...binding, ...update })).toEqual({
        revision: 0,
        grant: null
      });
    }
    expect(decrypt.mock.calls.some(([cipher]) => cipher === sealed)).toBe(false);
    expect((await reopened.read(binding, 1)).grant).toEqual(grant);
    expect(decrypt.mock.calls.filter(([cipher]) => cipher === sealed)).toHaveLength(1);
    const attempts = await Promise.allSettled([
      store.save(binding, 1, grant),
      store.save(binding, 1, grant)
    ]);
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find((attempt) => attempt.status === 'rejected')).toMatchObject({
      reason: { code: 'console_grant_changed' }
    });
    expect(await reopened.ownerStatus(binding)).toEqual({ revision: 2, grant: target });
    await expect(store.revoke(binding, 1)).rejects.toMatchObject({ code: 'console_grant_changed' });
    const reapproved = { ...binding, approvalDigest: 'replaced-before-revoke' };
    expect(await reopened.revoke(reapproved, 2)).toEqual({
      revision: 3,
      stored: false,
      grant: null
    });
    await expect(store.read(binding, 2)).rejects.toMatchObject({ code: 'console_grant_changed' });
    expect(await store.read(binding, 3)).toEqual({ revision: 3, grant: null });
    expect(
      (
        await db.query(
          'SELECT action,principal_id,user_id FROM authorization_decisions ORDER BY rowid'
        )
      ).rows
    ).toEqual(
      ['save', 'read', 'save', 'revoke'].map((action) => ({
        action: 'memory.console.' + action,
        principal_id: binding.accountId,
        user_id: binding.userId
      }))
    );
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
