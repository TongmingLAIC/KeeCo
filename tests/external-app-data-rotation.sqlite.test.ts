import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import { ExternalAppData } from '../apps/api/src/external-app-data.js';
import { openSqliteExternalAppDataStorage } from '../apps/api/src/external-app-data-storage.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-rotation-'));
  const path = join(root, 'data.sqlite');
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  let db = await SqliteDatabase.open(path);
  const binding = {
    installationId: newEntityId(),
    tenantId: newEntityId(),
    owner: { kind: 'local-owner' as const, id: newEntityId() },
    providerAppId: newEntityId(),
    externalAccountId: newEntityId()
  };
  let allowed = true;
  const open = async () => {
    const credentials = await openSqliteCredentialStore(db, box);
    const storage = await openSqliteExternalAppDataStorage(db);
    const data = new ExternalAppData(
      credentials,
      storage,
      async () => {
        if (!allowed) throw new Error('revoked');
      },
      async (_b, _a, _s, _r, task) => db.withCommitGuard([{ sql: 'SELECT 1', expectRows: 1 }], task)
    );
    return { credentials, storage, data };
  };
  return {
    binding,
    open,
    get db() {
      return db;
    },
    setAllowed(value: boolean) {
      allowed = value;
    },
    async restart() {
      await db.close();
      db = await SqliteDatabase.open(path);
      return open();
    },
    async cleanup() {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it('rotates multiple bounded pages, preserves data across restart and removes the old key at completion', async () => {
  const f = await fixture();
  try {
    let { data, credentials } = await f.open();
    const address = credentialKey('external-app-data-key', f.binding.installationId);
    await data.provision(f.binding);
    for (let i = 0; i < 20; i++) await data.write(f.binding, '', `doc-${i}`, new Uint8Array([i]));
    const before = await credentials.readRecord(f.binding.tenantId, address);
    expect(await data.rotate(f.binding)).toEqual({ complete: true, reencrypted: 20 });
    const pending = await credentials.readRecord(f.binding.tenantId, address);
    expect(pending).not.toEqual(before);
    await data.write(f.binding, '', 'new-doc', new Uint8Array([99]));
    ({ data, credentials } = await f.restart());
    for (let i = 0; i < 20; i++)
      expect(await data.read(f.binding, '', `doc-${i}`)).toEqual(new Uint8Array([i]));
    expect(await data.read(f.binding, '', 'new-doc')).toEqual(new Uint8Array([99]));
    const final = await credentials.readRecord(f.binding.tenantId, address);
    expect(final).not.toHaveProperty('rotation');
    expect(JSON.stringify(final)).not.toContain((before as { key: string }).key);
  } finally {
    await f.cleanup();
  }
});

it('keeps both keys and all content readable after a partially committed SQLite rotation fails', async () => {
  const f = await fixture();
  try {
    const { data, storage, credentials } = await f.open();
    await data.provision(f.binding);
    for (let i = 0; i < 3; i++) await data.write(f.binding, '', `doc-${i}`, new Uint8Array([i]));
    const replace = storage.replace!.bind(storage);
    let calls = 0;
    storage.replace = async (...args) => {
      if (++calls === 2) throw new Error('disk failure');
      return replace(...args);
    };
    await expect(data.rotate(f.binding)).rejects.toThrow('disk failure');
    expect(
      await credentials.readRecord(
        f.binding.tenantId,
        credentialKey('external-app-data-key', f.binding.installationId)
      )
    ).toHaveProperty('rotation');
    const restarted = await f.restart();
    for (let i = 0; i < 3; i++)
      expect(await restarted.data.read(f.binding, '', `doc-${i}`)).toEqual(new Uint8Array([i]));
    expect((await restarted.data.rotate(f.binding)).complete).toBe(true);
  } finally {
    await f.cleanup();
  }
});

it('requires explicit original resource names for v1 AAD and resumes without discarding legacy data', async () => {
  const f = await fixture();
  try {
    const { data, credentials, storage } = await f.open();
    const key = randomBytes(32),
      nonce = randomBytes(12),
      b = f.binding;
    await credentials.modifyRecord(
      b.tenantId,
      credentialKey('external-app-data-key', b.installationId),
      async () => ({ version: 1, state: 'active', binding: b, key: key.toString('base64') })
    );
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const identity = JSON.stringify([
      b.installationId,
      b.tenantId,
      b.owner.kind,
      b.owner.id,
      b.providerAppId,
      b.externalAccountId
    ]);
    cipher.setAAD(
      Buffer.from(JSON.stringify(['keeco-external-app-data-v1', identity, '', 'old/document']))
    );
    const sealed = Buffer.concat([cipher.update(Buffer.from('legacy content')), cipher.final()]);
    await storage.write(
      b.installationId,
      '',
      'old/document',
      JSON.stringify({
        version: 1,
        nonce: nonce.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: sealed.toString('base64')
      })
    );
    key.fill(0);
    await expect(data.rotate(b)).rejects.toThrow('external_app_data_legacy_resource_required');
    expect(new TextDecoder().decode((await data.read(b, '', 'old/document'))!)).toBe(
      'legacy content'
    );
    expect(await data.rotate(b, [{ partition: '', resourceKey: 'old/document' }])).toEqual({
      complete: true,
      reencrypted: 1
    });
    expect(new TextDecoder().decode((await data.read(b, '', 'old/document'))!)).toBe(
      'legacy content'
    );
    expect(JSON.parse((await storage.read(b.installationId, '', 'old/document'))!).version).toBe(2);
  } finally {
    await f.cleanup();
  }
});

it('does not discard the previous key when ciphertext or its index binding is tampered', async () => {
  const f = await fixture();
  try {
    const { data, storage, credentials } = await f.open();
    await data.provision(f.binding);
    await data.write(f.binding, '', 'doc', new Uint8Array([7]));
    const sealed = (await storage.read(f.binding.installationId, '', 'doc'))!;
    await storage.write(f.binding.installationId, '', 'other', sealed);
    await expect(data.rotate(f.binding)).rejects.toThrow('external_app_data_corrupt');
    expect(
      await credentials.readRecord(
        f.binding.tenantId,
        credentialKey('external-app-data-key', f.binding.installationId)
      )
    ).toHaveProperty('rotation');
    expect(await data.read(f.binding, '', 'doc')).toEqual(new Uint8Array([7]));
  } finally {
    await f.cleanup();
  }
});

it('refuses rotation after revocation or destruction and never resurrects the data key', async () => {
  const f = await fixture();
  try {
    const { data, credentials } = await f.open();
    await data.provision(f.binding);
    const address = credentialKey('external-app-data-key', f.binding.installationId);
    const before = await credentials.readRecord(f.binding.tenantId, address);
    f.setAllowed(false);
    await expect(data.rotate(f.binding)).rejects.toThrow('revoked');
    expect(await credentials.readRecord(f.binding.tenantId, address)).toEqual(before);
    f.setAllowed(true);
    await data.destroy(f.binding);
    await expect(data.rotate(f.binding)).rejects.toThrow('external_app_data_revoked');
  } finally {
    await f.cleanup();
  }
});

it('preserves a concurrent content update queued behind the installation rotation lock', async () => {
  const f = await fixture();
  try {
    const { data, storage } = await f.open();
    await data.provision(f.binding);
    await data.write(f.binding, '', 'doc', new Uint8Array([1]));
    let start!: () => void;
    const signal = new Promise<void>((resolve) => {
      start = resolve;
    });
    const update = signal.then(() => data.write(f.binding, '', 'doc', new Uint8Array([2])));
    const scan = storage.scan.bind(storage);
    let fired = false;
    storage.scan = async (...args) => {
      const rows = await scan(...args);
      if (!fired) {
        fired = true;
        start();
      }
      return rows;
    };
    expect((await data.rotate(f.binding)).complete).toBe(true);
    await update;
    expect(await data.read(f.binding, '', 'doc')).toEqual(new Uint8Array([2]));
  } finally {
    await f.cleanup();
  }
});

it('keeps the previous key when authority is revoked before the transaction that would drop it', async () => {
  const f = await fixture();
  try {
    const { credentials, storage } = await f.open();
    await f.db.query('CREATE TABLE rotation_policy(allowed INTEGER NOT NULL)', []);
    await f.db.query('INSERT INTO rotation_policy VALUES(1)', []);
    const data = new ExternalAppData(
      credentials,
      storage,
      async () => {},
      async (_b, _a, _s, _r, task) =>
        f.db.withCommitGuard(
          [{ sql: 'SELECT 1 FROM rotation_policy WHERE allowed=1', expectRows: 1 }],
          task
        )
    );
    await data.provision(f.binding);
    await data.write(f.binding, '', 'doc', new Uint8Array([1]));
    let revoke!: () => void;
    const signal = new Promise<void>((resolve) => {
      revoke = resolve;
    });
    const revoked = signal.then(() => f.db.query('UPDATE rotation_policy SET allowed=0', []));
    const transact = credentials.transactRecord.bind(credentials);
    credentials.transactRecord = async (tenantId, address, work) => {
      const current = await credentials.readRecord(tenantId, address);
      if (current && typeof current === 'object' && 'rotation' in current) {
        revoke();
        await revoked;
      }
      return transact(tenantId, address, work);
    };
    await expect(data.rotate(f.binding)).rejects.toThrow();
    const current = await credentials.readRecord(
      f.binding.tenantId,
      credentialKey('external-app-data-key', f.binding.installationId)
    );
    expect(current).toHaveProperty('rotation');
    expect(await data.read(f.binding, '', 'doc')).toEqual(new Uint8Array([1]));
    await f.db.query('UPDATE rotation_policy SET allowed=1', []);
    credentials.transactRecord = transact;
    expect(await data.rotate(f.binding)).toEqual({ complete: true, reencrypted: 1 });
  } finally {
    await f.cleanup();
  }
});
