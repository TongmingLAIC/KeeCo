import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { assertRevocationContract } from './helpers/connection-revocation-contract.js';
import {
  assertAuthCommitContract,
  assertAppLessAuthCommitContract
} from './helpers/connection-auth-commit-contract.js';
import { assertRefreshContract } from './helpers/connection-refresh-contract.js';
import { assertExternalAccountBinding } from './helpers/connection-external-account-contract.js';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import type { ProviderAppInput } from '@keeco/contracts';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  SqlConnectionCoreStore,
  openSqliteConnectionCoreStore,
  type AuthAttemptRecord,
  type ConnectionIndexRecord,
  type ProviderAppOwner
} from '@keeco/connections';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

/**
 * 连接核心存储（SQLite 端）的行为契约（§4.4）：应用幂等登记、外部账号
 * 去重、连接索引唯一活动约束、尝试租约 CAS 与偏好读写。PG 端在
 * connections-core-store.pg.test.ts 走同一套断言。个人应用所有者契约
 * （2026-10-30 个人提供方应用所有权计划）：owner 是唯一归属权威，
 * tenantId 只保留首次登记时的凭据分区，无主历史行原样保留不认领。
 */

let dir: string;
let db: SqliteDatabase;
let store: SqlConnectionCoreStore;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-connections-core-'));
  db = await SqliteDatabase.open(join(dir, 'core.db'));
  store = await openSqliteConnectionCoreStore(db);
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

it('atomically publishes authorization and rolls back conflicting attempts', async () => {
  const credentials = await openSqliteCredentialStore(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  await assertAuthCommitContract(store, credentials);
  await assertAppLessAuthCommitContract(store, credentials);
});

it('coordinates refresh leases and rejects stale credential publication', async () => {
  const credentials = await openSqliteCredentialStore(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  await assertRefreshContract(store, credentials);
});

function connectionOf(overrides: Partial<ConnectionIndexRecord> = {}): ConnectionIndexRecord {
  return {
    connectionId: 'conn-1',
    tenantId: 'tenant-1',
    userId: 'user-1',
    providerId: 'github',
    providerAppId: 'app-1',
    externalAccountId: 'ext-1',
    authMethod: 'device-code',
    grantedScopes: ['repo'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null,
    createdAt: '2026-10-30T00:00:00Z',
    updatedAt: '2026-10-30T00:00:00Z',
    ...overrides
  };
}

function attemptOf(overrides: Partial<AuthAttemptRecord> = {}): AuthAttemptRecord {
  return {
    attemptId: 'attempt-1',
    tenantId: 'tenant-1',
    userId: 'user-1',
    initiatorKind: 'account',
    providerId: 'github',
    providerAppId: 'app-1',
    authMethod: 'device-code',
    connectionId: null,
    requestedScopes: ['repo'],
    stateHash: null,
    returnTo: null,
    status: 'pending',
    failureCode: null,
    lastStep: null,
    leaseOwner: null,
    leaseUntil: null,
    expiresAt: null,
    createdAt: '2026-10-30T00:00:00Z',
    updatedAt: '2026-10-30T00:00:00Z',
    ...overrides
  };
}

describe('provider apps', () => {
  it('registers apps idempotently per provider/tenant/clientId and keeps secrets out of rows', async () => {
    const first = await store.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'confidential',
      clientId: 'conf-1',
      tenantId: 'tenant-1',
      redirectUris: ['https://app.example/cb']
    });
    expect(first.secretRef).toBe(`provider-app/${first.appId}`);
    // appId 必须是真实实体 id：授权尝试行与凭据引用都指向它。
    expect(first.appId).toMatch(/^[0-9a-f]{8}-/);
    expect(first.status).toBe('active');

    const again = await store.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'confidential',
      clientId: 'conf-1',
      tenantId: 'tenant-1',
      redirectUris: ['https://app.example/cb-2']
    });
    expect(again.appId).toBe(first.appId);
    expect(again.redirectUris).toEqual(['https://app.example/cb-2']);

    const publicApp = await store.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: 'pub-1',
      tenantId: null,
      redirectUris: []
    });
    expect(publicApp.secretRef).toBeNull();
    expect(publicApp.tenantId).toBeNull();

    // 平台应用与企业应用可以同名 client_id：租户作用域区分。
    const sameClientEnterprise = await store.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'public',
      clientId: 'pub-1',
      tenantId: 'tenant-1',
      redirectUris: []
    });
    expect(sameClientEnterprise.appId).not.toBe(publicApp.appId);

    const listed = await store.listApps({ providerId: 'github', tenantId: 'tenant-1' });
    expect(listed.filter((app) => app.clientId === 'conf-1')).toHaveLength(1);
    expect(await store.appOf(publicApp.appId)).toMatchObject({ clientId: 'pub-1' });
    expect(await store.appOf('app-none')).toBeNull();
  });
});

describe('personal app owners', () => {
  const ownerA: ProviderAppOwner = { kind: 'account', id: newEntityId() };
  const ownerB: ProviderAppOwner = { kind: 'local-owner', id: newEntityId() };

  function personalInput(
    overrides: Partial<
      ProviderAppInput & { tenantId: string | null; owner?: ProviderAppOwner | null }
    > = {}
  ): ProviderAppInput & { tenantId: string | null; owner?: ProviderAppOwner | null } {
    return {
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'public',
      clientId: 'p-1',
      tenantId: 'tenant-1',
      redirectUris: ['https://app.example/cb'],
      ...overrides
    };
  }

  it('rejects personal saves without a valid owner and non-personal saves with one', async () => {
    await expect(store.saveApp(personalInput())).rejects.toMatchObject({
      code: 'connection_core_invalid'
    });
    await expect(
      store.saveApp(personalInput({ owner: { kind: 'account', id: 'not-a-uuid' } }))
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    // UUID v4（版本位不对）同样拒绝。
    await expect(
      store.saveApp(
        personalInput({ owner: { kind: 'account', id: '0f0e0d0c-1b2a-4c3d-8e9f-a0b1c2d3e4f5' } })
      )
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    await expect(
      store.saveApp(
        personalInput({ owner: { kind: 'team', id: newEntityId() } as unknown as ProviderAppOwner })
      )
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'enterprise',
        clientType: 'public',
        clientId: 'p-owner-forbidden',
        tenantId: 'tenant-1',
        redirectUris: [],
        owner: ownerA
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'product',
        clientType: 'public',
        clientId: 'p-owner-forbidden',
        tenantId: null,
        redirectUris: [],
        owner: ownerA
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    // product 新写必须全局；enterprise 新写必须锚定非空租户。
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'product',
        clientType: 'public',
        clientId: 'p-tenant-forbidden',
        tenantId: 'tenant-1',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'enterprise',
        clientType: 'public',
        clientId: 'p-tenant-forbidden',
        tenantId: null,
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'enterprise',
        clientType: 'public',
        clientId: 'p-tenant-forbidden',
        tenantId: '',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
  });

  it('anchors personal apps to their owner, stable across tenants', async () => {
    const first = await store.saveApp(personalInput({ owner: ownerA }));
    expect(first.owner).toEqual(ownerA);
    expect(first.tenantId).toBe('tenant-1');

    // 同 owner 跨 tenant 保存：同一权威 appId，凭据分区保留首次 tenant。
    const again = await store.saveApp(
      personalInput({
        tenantId: 'tenant-2',
        owner: ownerA,
        redirectUris: ['https://app.example/cb-2']
      })
    );
    expect(again.appId).toBe(first.appId);
    expect(again.tenantId).toBe('tenant-1');
    expect(again.redirectUris).toEqual(['https://app.example/cb-2']);

    // 同租户、同 clientId、不同 owner：独立应用，互不覆盖（v1 的租户唯一键
    // 会错误碰撞；三类隔离键按 owner 区分）。
    const other = await store.saveApp(personalInput({ owner: ownerB }));
    expect(other.appId).not.toBe(first.appId);
    expect(other.owner).toEqual(ownerB);

    // 机密客户端的秘密引用稳定指向权威 appId，不随保存者租户漂移。
    const confidential = await store.saveApp(
      personalInput({ clientId: 'p-conf', clientType: 'confidential', owner: ownerA })
    );
    const confidentialAgain = await store.saveApp(
      personalInput({
        clientId: 'p-conf',
        clientType: 'confidential',
        tenantId: 'tenant-9',
        owner: ownerA
      })
    );
    expect(confidentialAgain.appId).toBe(confidential.appId);
    expect(confidentialAgain.secretRef).toBe(`provider-app/${confidential.appId}`);
  });

  it('keeps the three app classes with one clientId from overwriting each other', async () => {
    const product = await store.saveApp({
      providerId: 'gitee',
      appType: 'product',
      clientType: 'public',
      clientId: 'shared-1',
      tenantId: null,
      redirectUris: []
    });
    const enterprise = await store.saveApp({
      providerId: 'gitee',
      appType: 'enterprise',
      clientType: 'public',
      clientId: 'shared-1',
      tenantId: 'tenant-1',
      redirectUris: []
    });
    const personal = await store.saveApp({
      providerId: 'gitee',
      appType: 'personal',
      clientType: 'public',
      clientId: 'shared-1',
      tenantId: 'tenant-1',
      redirectUris: [],
      owner: ownerA
    });
    expect(new Set([product.appId, enterprise.appId, personal.appId]).size).toBe(3);
    expect(product.owner).toBeNull();
    expect(enterprise.owner).toBeNull();
  });

  it('filters listings by owner as an intersection, never a substitute for authorization', async () => {
    const mine = await store.listApps({ owner: ownerA });
    expect(mine.length).toBeGreaterThan(0);
    expect(
      mine.every((app) => app.owner?.kind === ownerA.kind && app.owner?.id === ownerA.id)
    ).toBe(true);
    const narrowed = await store.listApps({ providerId: 'feishu', owner: ownerA });
    expect(narrowed.every((app) => app.providerId === 'feishu')).toBe(true);
    expect(narrowed.some((app) => app.clientId === 'p-1')).toBe(true);
    const others = await store.listApps({ owner: ownerB });
    expect(others.some((app) => app.clientId === 'p-1')).toBe(true);
    // owner 过滤永不返回无主行。
    expect([...mine, ...others].every((app) => app.owner !== null)).toBe(true);
  });

  it('converges concurrent saves of the same personal app onto one authoritative appId', async () => {
    const ownerC: ProviderAppOwner = { kind: 'account', id: newEntityId() };
    const saves = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store.saveApp(
          personalInput({
            clientId: 'p-race',
            tenantId: 'tenant-race',
            owner: ownerC,
            redirectUris: [`https://app.example/cb-${index}`]
          })
        )
      )
    );
    expect(new Set(saves.map((record) => record.appId)).size).toBe(1);
    const rows = await store.listApps({ providerId: 'feishu', owner: ownerC });
    expect(rows.filter((app) => app.clientId === 'p-race')).toHaveLength(1);
  });

  it('leaves ownerless legacy personal rows untouched and unclaimed', async () => {
    await db.query(
      `INSERT INTO connection_provider_apps
        (id, provider_id, app_type, client_type, tenant_id, tenant_scope, client_id,
         secret_ref, redirect_uris, status, created_at, updated_at)
       VALUES ('legacy-personal-1','feishu','personal','public','tenant-1','tenant-1','legacy-1',
         NULL,'[]','active','2026-10-29T00:00:00Z','2026-10-29T00:00:00Z')`
    );
    const before = await store.appOf('legacy-personal-1');
    expect(before?.owner).toBeNull();
    expect(before?.tenantId).toBe('tenant-1');

    // 重新登记同 clientId 的个人应用：新权威行独立，旧行不被认领、不被覆盖。
    const fresh = await store.saveApp(personalInput({ clientId: 'legacy-1', owner: ownerA }));
    expect(fresh.appId).not.toBe('legacy-personal-1');
    const after = await store.appOf('legacy-personal-1');
    expect(after?.owner).toBeNull();
    expect(after?.updatedAt).toBe(before?.updatedAt);

    // owner 过滤不包含无主行；无 owner 过滤的租户列表仍保留它（不删除）。
    const mine = await store.listApps({
      providerId: 'feishu',
      tenantId: 'tenant-1',
      owner: ownerA
    });
    expect(mine.some((app) => app.appId === 'legacy-personal-1')).toBe(false);
    const legacy = await store.listApps({ providerId: 'feishu', tenantId: 'tenant-1' });
    expect(legacy.some((app) => app.appId === 'legacy-personal-1')).toBe(true);
  });
});

describe('external accounts', () => {
  it('keeps provider and external tenant bindings immutable during concurrent upserts', async () => {
    await assertExternalAccountBinding(
      store,
      async (id) =>
        (await db.query('SELECT * FROM connection_external_accounts WHERE id=?', [id])).rows[0]!
    );
  });
  it('deduplicates by provider app and subject', async () => {
    const first = await store.upsertExternalAccount({
      providerId: 'github',
      providerAppId: 'app-1',
      subject: 'octocat-1',
      tenantKey: null,
      label: 'Octocat'
    });
    const again = await store.upsertExternalAccount({
      providerId: 'github',
      providerAppId: 'app-1',
      subject: 'octocat-1',
      tenantKey: null,
      label: '改名之后'
    });
    expect(again.id).toBe(first.id);
    expect(again.label).toBe('改名之后');

    const other = await store.upsertExternalAccount({
      providerId: 'github',
      providerAppId: 'app-1',
      subject: 'octocat-2',
      tenantKey: null,
      label: 'Octocat 2'
    });
    expect(other.id).not.toBe(first.id);
  });
});

describe('connection index rows', () => {
  it('enforces one active connection per owner/app/account and scopes listings', async () => {
    const inserted = await store.insertConnection(
      connectionOf({ connectionId: 'conn-live', externalAccountId: 'ext-unique-1' })
    );
    expect(inserted.status).toBe('active');

    const mine = await store.listConnections('tenant-1', 'user-1', { providerId: 'github' });
    expect(mine.map((row) => row.connectionId)).toContain('conn-live');
    expect(await store.listConnections('tenant-1', 'user-2')).toEqual([]);
    expect(await store.listConnections('tenant-1', 'user-1', { providerId: 'gitee' })).toEqual([]);

    const patched = await store.updateConnection('conn-live', {
      status: 'revoked',
      grantedScopes: ['repo', 'gist'],
      credentialRevision: 2
    });
    expect(patched).toMatchObject({ status: 'revoked', credentialRevision: 2 });
    expect(patched.grantedScopes).toEqual(['repo', 'gist']);

    // 撤销后同一外部账号可以重新建立活动连接（约束只看 active）。
    const renewed = await store.insertConnection(
      connectionOf({ connectionId: 'conn-new', externalAccountId: 'ext-unique-1' })
    );
    expect(renewed.status).toBe('active');

    // 两个 active 同应用同账号：唯一约束拒绝，引擎把它折算为连接冲突。
    await expect(
      store.insertConnection(
        connectionOf({ connectionId: 'conn-twin', externalAccountId: 'ext-unique-1' })
      )
    ).rejects.toThrow(/connections_one_active|UNIQUE/);

    expect(await store.connectionOf('conn-none')).toBeNull();
  });
});

describe('authorization attempts', () => {
  it('persists revocation receipts and fences concurrent recovery workers', async () => {
    await assertRevocationContract(store);
  });
  it('lists only pending attempts for host recovery from a new store instance', async () => {
    await store.insertAttempt(attemptOf({ attemptId: 'recover-pending' }));
    await store.insertAttempt(attemptOf({ attemptId: 'recover-done', status: 'cancelled' }));
    const reopened = new SqlConnectionCoreStore(sqliteEngine(db));
    const pending = await reopened.listPendingAttempts();
    expect(pending.map((row) => row.attemptId)).toContain('recover-pending');
    expect(pending.map((row) => row.attemptId)).not.toContain('recover-done');
    expect(pending.every((row) => row.status === 'pending')).toBe(true);
  });
  it('persists steps and locates pending attempts by state hash only', async () => {
    const step = {
      kind: 'show-code' as const,
      userCode: 'ABCD',
      verificationUri: 'https://gh/device',
      intervalSec: 5,
      expiresAt: '2026-10-30T01:00:00Z'
    };
    const record = await store.insertAttempt(
      attemptOf({ attemptId: 'attempt-state', stateHash: 'hash-1', lastStep: step })
    );
    expect(record.lastStep).toEqual(step);
    expect((await store.attemptOf('attempt-state'))!.stateHash).toBe('hash-1');

    const found = await store.findPendingAttemptByState('hash-1');
    expect(found?.attemptId).toBe('attempt-state');
    expect(await store.findPendingAttemptByState('hash-missing')).toBeNull();

    await store.updateAttempt('attempt-state', { status: 'completed' });
    expect(await store.findPendingAttemptByState('hash-1')).toBeNull();
    expect((await store.attemptOf('attempt-state'))!.status).toBe('completed');
  });

  it('runs device-code poll leases as compare-and-set between processes', async () => {
    await store.insertAttempt(attemptOf({ attemptId: 'attempt-lease' }));
    const future = new Date(Date.now() + 60_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();

    expect(await store.tryAcquireAttemptLease('attempt-lease', 'owner-a', future)).toBe(true);
    // 租约有效期内：他人抢不到，持有人可续。
    expect(await store.tryAcquireAttemptLease('attempt-lease', 'owner-b', future)).toBe(false);
    expect(await store.tryAcquireAttemptLease('attempt-lease', 'owner-a', future)).toBe(true);
    expect((await store.attemptOf('attempt-lease'))!.leaseOwner).toBe('owner-a');

    // 租约过期后：他人可接管。
    await store.updateAttempt('attempt-lease', { leaseUntil: past });
    expect(await store.tryAcquireAttemptLease('attempt-lease', 'owner-b', future)).toBe(true);

    // 结束的尝试不再出租。
    await store.updateAttempt('attempt-lease', { status: 'cancelled' });
    expect(await store.tryAcquireAttemptLease('attempt-lease', 'owner-c', future)).toBe(false);
  });

  it('marks expired attempts without deleting history', async () => {
    const past = new Date(Date.now() - 1_000).toISOString();
    const future = new Date(Date.now() + 600_000).toISOString();
    await store.insertAttempt(attemptOf({ attemptId: 'attempt-old', expiresAt: past }));
    await store.insertAttempt(attemptOf({ attemptId: 'attempt-fresh', expiresAt: future }));
    await store.insertAttempt(
      attemptOf({ attemptId: 'attempt-done', expiresAt: past, status: 'completed' })
    );

    const marked = await store.markExpiredAttempts(new Date().toISOString());
    expect(marked).toBeGreaterThanOrEqual(1);
    expect((await store.attemptOf('attempt-old'))!.status).toBe('expired');
    expect((await store.attemptOf('attempt-fresh'))!.status).toBe('pending');
    expect((await store.attemptOf('attempt-done'))!.status).toBe('completed');
  });
});

describe('connection preferences', () => {
  it('stores one preference per level/ref/connector and reads it back', async () => {
    await store.insertConnection(connectionOf({ connectionId: 'conn-pref' }));
    await store.setPreference({
      tenantId: 'tenant-1',
      userId: 'user-1',
      level: 'session',
      refId: 'session-9',
      connectorId: 'github-repos',
      connectionId: 'conn-pref'
    });
    await store.setPreference({
      tenantId: 'tenant-1',
      userId: 'user-1',
      level: 'session',
      refId: 'session-9',
      connectorId: 'github-repos',
      connectionId: 'conn-pref'
    });
    expect(
      await store.preferenceOf({
        tenantId: 'tenant-1',
        userId: 'user-1',
        level: 'session',
        refId: 'session-9',
        connectorId: 'github-repos'
      })
    ).toMatchObject({ connectionId: 'conn-pref' });
    expect(
      await store.preferenceOf({
        tenantId: 'tenant-1',
        userId: 'user-1',
        level: 'global',
        refId: 'global',
        connectorId: 'github-repos'
      })
    ).toBeNull();
    expect(
      await store.preferenceOf({
        tenantId: 'tenant-1',
        userId: 'user-2',
        level: 'session',
        refId: 'session-9',
        connectorId: 'github-repos'
      })
    ).toBeNull();
  });
});
