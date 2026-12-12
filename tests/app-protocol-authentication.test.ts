import { afterEach, describe, expect, it } from 'vitest';
import {
  IdentityAuthorizationService,
  ServiceAccountService,
  type AuthorizationActor,
  type ServiceAccountWriteInput
} from '@keeco/identity';
import {
  GatewayKeyService,
  GovernedGatewayKeyService,
  InMemoryGatewayApiKeyStore,
  InMemoryGatewayKeyAuditLog,
  InMemoryGatewayKeyTransactor,
  InMemoryGovernedKeyStore
} from '@keeco/model-gateway';
import { createIdentityPermissionPort } from '../apps/api/src/identity-authorization.js';
import {
  createMachineCredentialAuthority,
  MachineCredentialError,
  MachineCredentialFailureLog
} from '../apps/api/src/protocol-authentication.js';
import { openIdentityDirectory, type IdentityDirectory } from './helpers/identity-directory.js';

/**
 * The MachineCredentialAuthority adapter over the real services (a
 * throwaway SQLite identity directory, memory gateway keys). Invariants: the subject is the ACCOUNT
 * (`{kind:'service', id}`), never the owner; the account is re-read per
 * authentication (disabled account, suspended owner, revoked/expired/
 * rotated key all fail the next call, each with a deterministic code);
 * personal keys are not machine credentials; IP allowlist and endpoint
 * scope narrow the request with the legacy empty-means-unrestricted
 * semantics; error text never echoes the token; revalidation answers from
 * current facts only and never caches an allow across a dependency
 * failure; the long-run hand-over verifies the governed rotation link and
 * records recoverable rejections.
 */

const FIXED_NOW = new Date('2026-09-19T00:00:00Z');
const TENANT = 'tenant-a';
const MANAGER: AuthorizationActor = { userId: 'manager', tenantId: TENANT };

const opened: IdentityDirectory[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((directory) => directory.close()));
});

async function makeWorld() {
  const clock = { now: FIXED_NOW };
  const h = await openIdentityDirectory({ now: () => clock.now });
  opened.push(h);
  const { users, directory, transactor, audit } = h;
  const service = new IdentityAuthorizationService({
    users,
    directory,
    transactor,
    audit,
    now: () => clock.now
  });
  await h.seedUser({ id: 'manager', tenantId: TENANT, roles: ['api_admin'] });
  await h.seedUser({ id: 'colleague', tenantId: TENANT, roles: ['member'] });

  const accountStore = h.serviceAccounts;
  const accounts = new ServiceAccountService({
    store: accountStore,
    authorization: service,
    transactor,
    audit,
    now: () => clock.now
  });

  const keysStore = new InMemoryGatewayApiKeyStore();
  const keys = new GatewayKeyService(keysStore, {
    now: () => clock.now,
    accounts: {
      isAccountActive: async (tenantId, serviceAccountId) =>
        (await accountStore.get(tenantId, serviceAccountId))?.status === 'active'
    }
  });
  const keyAudit = new InMemoryGatewayKeyAuditLog();
  const keyTransactor = new InMemoryGatewayKeyTransactor(keysStore, keyAudit);
  const governedStore = new InMemoryGovernedKeyStore(keysStore);
  const governed = new GovernedGatewayKeyService({
    store: governedStore,
    accounts: accounts.authority,
    permissions: createIdentityPermissionPort(service),
    transactor: keyTransactor,
    audit: keyAudit,
    now: () => clock.now
  });

  const failureLog = new MachineCredentialFailureLog();
  const authority = createMachineCredentialAuthority({
    keys,
    accounts: accounts.authority,
    governed,
    failureLog,
    now: () => clock.now
  });
  return {
    users,
    accounts,
    accountStore,
    keys,
    keysStore,
    governed,
    governedStore,
    keyTransactor,
    keyAudit,
    authority,
    failureLog,
    clock
  };
}

type MintGrant = Partial<
  Pick<
    ServiceAccountWriteInput,
    'ownerUserId' | 'scopes' | 'endpointScope' | 'modelScope' | 'workspaceScope' | 'ipAllowlist'
  >
>;

async function mintKey(
  world: Awaited<ReturnType<typeof makeWorld>>,
  grant: MintGrant = {}
): Promise<{ accountId: string; keyId: string; token: string }> {
  const account = await world.accounts.create(MANAGER, {
    tenantId: TENANT,
    name: 'CI Bot',
    scopes: ['models.read'],
    endpointScope: ['/v1/*'],
    modelScope: ['gpt-x'],
    workspaceScope: [],
    ipAllowlist: [],
    ...grant
  });
  const { key, token } = await world.governed.create(MANAGER, {
    serviceAccountId: account.id,
    name: 'k'
  });
  return { accountId: account.id, keyId: key.id, token };
}

function rejection(error: unknown): MachineCredentialError {
  expect(error).toBeInstanceOf(MachineCredentialError);
  return error as MachineCredentialError;
}

describe('machine credential authority', () => {
  it('authenticates a governed key to the service subject, never the owner', async () => {
    const world = await makeWorld();
    const { accountId, keyId, token } = await mintKey(world);

    const credential = await world.authority.authenticate({ bearer: `Bearer ${token}` });
    expect(credential.subjectKind).toBe('service');
    expect(credential.subjectId).toBe(accountId);
    expect(credential.subjectId).not.toBe('manager');
    expect(credential.tenantId).toBe(TENANT);
    expect(credential.credentialId).toBe(keyId);
    expect(credential.authenticationMethod).toBe('http-api-key');
    expect(credential.account).toMatchObject({
      id: accountId,
      status: 'active',
      ownerUserId: 'manager',
      scopes: ['models.read']
    });
  });

  it('requires a bearer credential and rejects malformed or unknown tokens without echoing them', async () => {
    const world = await makeWorld();
    const { token } = await mintKey(world);

    const missing = rejection(
      await world.authority.authenticate({ bearer: null }).catch((error: unknown) => error)
    );
    expect(missing.code).toBe('machine_credential_required');

    for (const absent of [null, '', 'Basic abc', 'Bearer']) {
      const error = rejection(
        await world.authority.authenticate({ bearer: absent }).catch((e: unknown) => e)
      );
      expect(error.code).toBe('machine_credential_required');
    }
    for (const bad of [`Bearer ${token}extra`, 'Bearer lkdg_short']) {
      const error = rejection(
        await world.authority.authenticate({ bearer: bad }).catch((e: unknown) => e)
      );
      expect(error.code).toBe('machine_credential_invalid');
      expect(error.message).not.toContain(token);
    }
  });

  it('rejects personal keys: they are user credentials, not machine credentials', async () => {
    const world = await makeWorld();
    const { token } = await world.keys.create({ tenantId: TENANT, userId: 'manager', name: 'p' });
    const error = rejection(
      await world.authority.authenticate({ bearer: `Bearer ${token}` }).catch((e: unknown) => e)
    );
    expect(error.code).toBe('machine_credential_invalid');
  });

  it('re-reads the account: a disabled account fails the very next authentication', async () => {
    const world = await makeWorld();
    const { accountId, token } = await mintKey(world);
    await expect(
      world.authority.authenticate({ bearer: `Bearer ${token}` })
    ).resolves.toMatchObject({ subjectId: accountId });

    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      status: 'disabled'
    });
    const error = rejection(
      await world.authority.authenticate({ bearer: `Bearer ${token}` }).catch((e: unknown) => e)
    );
    // The key service's liveness reader fires inside verify (defense in
    // depth): deterministic rejection, code collapsed to invalid.
    expect(error.code).toBe('machine_credential_invalid');
    expect(error.message).toContain('gateway_key_revoked');
  });

  it('enforces the credential IP allowlist with CIDR and fails closed without an address', async () => {
    const world = await makeWorld();
    const { token } = await mintKey(world, {
      ipAllowlist: ['10.0.0.0/8', '192.168.1.5', '::1/128']
    }); // empty key request inherits the account allowlist

    await expect(
      world.authority.authenticate({ bearer: `Bearer ${token}`, remoteAddress: '10.1.2.3' })
    ).resolves.toMatchObject({ subjectKind: 'service' });
    await expect(
      world.authority.authenticate({ bearer: `Bearer ${token}`, remoteAddress: '192.168.1.5' })
    ).resolves.toMatchObject({ subjectKind: 'service' });
    await expect(
      world.authority.authenticate({ bearer: `Bearer ${token}`, remoteAddress: '::1' })
    ).resolves.toMatchObject({ subjectKind: 'service' });

    const denied = rejection(
      await world.authority
        .authenticate({ bearer: `Bearer ${token}`, remoteAddress: '8.8.8.8' })
        .catch((e: unknown) => e)
    );
    expect(denied.code).toBe('machine_credential_ip_rejected');

    const noAddress = rejection(
      await world.authority.authenticate({ bearer: `Bearer ${token}` }).catch((e: unknown) => e)
    );
    expect(noAddress.code).toBe('machine_credential_ip_rejected');
  });

  it('enforces the endpoint scope with the legacy wildcard semantics; absent = unrestricted', async () => {
    const restricted = await makeWorld();
    const narrow = await mintKey(restricted, { endpointScope: ['/v1/*'] });
    await expect(
      restricted.authority.authenticate({
        bearer: `Bearer ${narrow.token}`,
        remoteAddress: '10.0.0.1',
        endpoint: '/v1/chat/completions'
      })
    ).resolves.toMatchObject({ subjectKind: 'service' });
    const blocked = rejection(
      await restricted.authority
        .authenticate({
          bearer: `Bearer ${narrow.token}`,
          remoteAddress: '10.0.0.1',
          endpoint: '/admin'
        })
        .catch((e: unknown) => e)
    );
    expect(blocked.code).toBe('machine_credential_endpoint_rejected');

    const open = await makeWorld(); // empty endpointScope = no restriction recorded
    const any = await mintKey(open, { endpointScope: [] });
    await expect(
      open.authority.authenticate({ bearer: `Bearer ${any.token}`, endpoint: '/anything' })
    ).resolves.toMatchObject({ subjectKind: 'service' });
  });

  it('a revoked key stops authenticating', async () => {
    const world = await makeWorld();
    const { keyId, token } = await mintKey(world);
    await world.governed.revoke(MANAGER, keyId);
    const error = rejection(
      await world.authority.authenticate({ bearer: `Bearer ${token}` }).catch((e: unknown) => e)
    );
    expect(error.code).toBe('machine_credential_invalid');
  });
});

describe('machine credential revalidation (§4)', () => {
  it('allows a healthy credential and reports the current revision and intersection', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world, { scopes: ['models.read', 'models.write'] });

    const verdict = await world.authority.revalidate({
      tenantId: TENANT,
      subject: { kind: 'service', id: accountId },
      credentialId: keyId,
      requiredOperation: 'models.read'
    });
    // The key inherited the full account grant, so the intersection is the
    // account set; the revision is the account's, re-read now.
    expect(verdict).toMatchObject({
      decision: 'allow',
      subjectId: accountId,
      tenantId: TENANT,
      credentialId: keyId,
      revision: 1,
      scopes: ['models.read', 'models.write']
    });

    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read', 'models.write']
    }); // any committed update advances the revision
    const next = await world.authority.revalidate({
      tenantId: TENANT,
      subject: { kind: 'service', id: accountId },
      credentialId: keyId,
      requiredOperation: 'models.read'
    });
    expect(next).toMatchObject({ decision: 'allow', revision: 2 });
  });

  it('a narrowed key intersects: the effective grant is account ∩ key scopes', async () => {
    const world = await makeWorld();
    const account = await world.accounts.create(MANAGER, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read', 'models.write', 'models.list'],
      endpointScope: [],
      modelScope: [],
      workspaceScope: [],
      ipAllowlist: []
    });
    const { key } = await world.governed.create(MANAGER, {
      serviceAccountId: account.id,
      name: 'narrow',
      scopes: ['models.read', 'models.list']
    });

    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: account.id },
        credentialId: key.id,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'allow', scopes: ['models.read', 'models.list'] });
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: account.id },
        credentialId: key.id,
        requiredOperation: 'models.write' // in the ACCOUNT, not in the key
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'operation_not_granted' });
  });

  it('an empty operation dimension denies EVERYTHING: protocol access is an explicit grant', async () => {
    const world = await makeWorld();
    const account = await world.accounts.create(MANAGER, {
      tenantId: TENANT,
      name: 'No operations',
      scopes: [], // no recorded grant
      endpointScope: [],
      modelScope: [],
      workspaceScope: [],
      ipAllowlist: []
    });
    const { key } = await world.governed.create(MANAGER, {
      serviceAccountId: account.id,
      name: 'k'
    }); // key inherits the empty grant too
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: account.id },
        credentialId: key.id,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'operation_not_granted' });
  });

  it('revoking all scopes on the service account denies existing keys with previously granted scopes', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world, { scopes: ['models.read', 'models.write'] });

    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: accountId },
        credentialId: keyId,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'allow', scopes: ['models.read', 'models.write'] });

    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: []
    });

    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: accountId },
        credentialId: keyId,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'operation_not_granted' });
  });

  it('a bound key with no recorded operation scopes cannot inherit account operations during revalidation', async () => {
    const world = await makeWorld();
    const account = await world.accounts.create(MANAGER, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read'],
      endpointScope: [],
      modelScope: [],
      workspaceScope: [],
      ipAllowlist: []
    });
    const rawKey = await world.keys.create({
      tenantId: TENANT,
      serviceAccountId: account.id,
      name: 'unscoped-key'
    });

    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: account.id },
        credentialId: rawKey.key.id,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'operation_not_granted' });
  });

  it('revocation, expiry and the rotation deadline each deny with their own reason', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world);
    const subject = { kind: 'service', id: accountId } as const;

    // Revocation.
    await world.governed.revoke(MANAGER, keyId);
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: keyId,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'credential_revoked' });

    // Expiry (a fresh bound key with a deadline).
    const expiring = await world.keys.create({
      tenantId: TENANT,
      serviceAccountId: accountId,
      name: 'e',
      expiresAt: new Date(FIXED_NOW.getTime() + 1_000).toISOString()
    });
    world.clock.now = new Date(FIXED_NOW.getTime() + 2_000);
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: expiring.key.id,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'credential_expired' });

    // Rotation overlap: allowed before the deadline, rotation_due after,
    // revoked after the sweeper.
    world.clock.now = FIXED_NOW;
    const rotating = await mintKey(world);
    const rotated = await world.governed.rotate(MANAGER, rotating.keyId, { overlapHours: 2 });
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: rotating.accountId },
        credentialId: rotating.keyId,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'allow' });
    world.clock.now = new Date(FIXED_NOW.getTime() + 2 * 3_600_000 + 1);
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: rotating.accountId },
        credentialId: rotating.keyId,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'credential_rotation_due' });
    await world.governedStore.revokeDueRotations(world.clock.now.toISOString());
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: rotating.accountId },
        credentialId: rotating.keyId,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'credential_revoked' });
    // The successor stays valid through all of it.
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: rotating.accountId },
        credentialId: rotated.key.id,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'allow', credentialId: rotated.key.id });
  });

  it('account and owner state deny deterministically: disabled, suspended owner, missing account', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world, { ownerUserId: 'colleague' });
    const subject = { kind: 'service', id: accountId } as const;
    const query = {
      tenantId: TENANT,
      subject,
      credentialId: keyId,
      requiredOperation: 'models.read'
    };

    await expect(world.authority.revalidate(query)).resolves.toMatchObject({ decision: 'allow' });

    // Owner suspended: the account is fine, the OWNER is not.
    await world.users.setUserStatus('colleague', 'suspended', FIXED_NOW.toISOString());
    await expect(world.authority.revalidate(query)).resolves.toMatchObject({
      decision: 'deny',
      reason: 'owner_inactive'
    });
    await world.users.setUserStatus('colleague', 'active', FIXED_NOW.toISOString());
    await expect(world.authority.revalidate(query)).resolves.toMatchObject({ decision: 'allow' });

    // Account disabled.
    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      status: 'disabled'
    });
    await expect(world.authority.revalidate(query)).resolves.toMatchObject({
      decision: 'deny',
      reason: 'account_disabled'
    });

    // Unknown account/subject-kind — and note the check ORDER: the subject
    // state dominates, so with this account disabled an unknown credential
    // reports account_disabled, not credential_not_found.
    await expect(
      world.authority.revalidate({ ...query, subject: { kind: 'service', id: 'ghost0000000' } })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'account_not_found' });
    await expect(
      world.authority.revalidate({ ...query, subject: { kind: 'user', id: accountId } })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'subject_not_service' });
    await expect(
      world.authority.revalidate({ ...query, credentialId: 'gk_unknown' })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'account_disabled' });
  });

  it('a credential bound to ANOTHER account is not this subject’s credential', async () => {
    const world = await makeWorld();
    const a = await mintKey(world);
    const b = await mintKey(world);
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: a.accountId },
        credentialId: b.keyId,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'credential_not_bound' });
  });

  it('workspace scope: the account boundary and a narrowed key both apply', async () => {
    const world = await makeWorld();
    const scoped = await mintKey(world, { workspaceScope: ['ws-1', 'ws-2'] });
    const subject = { kind: 'service', id: scoped.accountId } as const;
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: scoped.keyId,
        requiredOperation: 'models.read',
        workspaceId: 'ws-1'
      })
    ).resolves.toMatchObject({ decision: 'allow' });

    // The account leaves the workspace: the very next revalidation denies.
    // (Updates are full-row: every dimension must be carried.)
    await world.accounts.update(MANAGER, scoped.accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read'],
      endpointScope: ['/v1/*'],
      modelScope: ['gpt-x'],
      workspaceScope: ['ws-2'],
      ipAllowlist: []
    });
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: scoped.keyId,
        requiredOperation: 'models.read',
        workspaceId: 'ws-1'
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'workspace_out_of_scope' });

    // A key narrowed to a subset of the account's workspaces constrains too.
    // Widen the account back so ws-1 is INSIDE the account scope but outside
    // the narrowed key's — only the key dimension denies then.
    await world.accounts.update(MANAGER, scoped.accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read'],
      endpointScope: ['/v1/*'],
      modelScope: ['gpt-x'],
      workspaceScope: ['ws-1', 'ws-2'],
      ipAllowlist: []
    });
    const narrowed = await world.governed.create(MANAGER, {
      serviceAccountId: scoped.accountId,
      name: 'narrow',
      workspaceScope: ['ws-2']
    });
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: narrowed.key.id,
        requiredOperation: 'models.read',
        workspaceId: 'ws-2'
      })
    ).resolves.toMatchObject({ decision: 'allow' });
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: narrowed.key.id,
        requiredOperation: 'models.read',
        workspaceId: 'ws-1' // in the account scope, outside the key's
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'workspace_out_of_scope' });
  });

  it('endpoint and address resource checks deny with their own reasons', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world, {
      endpointScope: ['/v1/*'],
      ipAllowlist: ['10.0.0.0/8']
    });
    const query = {
      tenantId: TENANT,
      subject: { kind: 'service' as const, id: accountId },
      credentialId: keyId,
      requiredOperation: 'models.read'
    };
    await expect(
      world.authority.revalidate({
        ...query,
        resource: { endpoint: '/v1/chat', remoteAddress: '10.1.2.3' }
      })
    ).resolves.toMatchObject({ decision: 'allow' });
    await expect(
      world.authority.revalidate({ ...query, resource: { endpoint: '/admin' } })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'endpoint_not_permitted' });
    await expect(
      world.authority.revalidate({ ...query, resource: { remoteAddress: '8.8.8.8' } })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'address_not_permitted' });
    await expect(
      world.authority.revalidate({ ...query, resource: { remoteAddress: null } })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'address_not_permitted' });
  });

  it('a dependency failure is unavailable — and nothing stale survives the outage', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world);
    const query = {
      tenantId: TENANT,
      subject: { kind: 'service' as const, id: accountId },
      credentialId: keyId,
      requiredOperation: 'models.read'
    };

    const failing = createMachineCredentialAuthority({
      keys: world.keys,
      accounts: {
        read: async () => {
          throw new Error('identity db down');
        }
      }
    });
    await expect(failing.revalidate(query)).resolves.toMatchObject({
      decision: 'unavailable',
      reason: 'account authority unavailable'
    });

    // While the authority was down the account was disabled — when it comes
    // back the verdict is the CURRENT fact, never a cached allow.
    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      status: 'disabled'
    });
    const recovered = createMachineCredentialAuthority({
      keys: world.keys,
      accounts: world.accounts.authority
    });
    await expect(recovered.revalidate(query)).resolves.toMatchObject({
      decision: 'deny',
      reason: 'account_disabled'
    });

    // The key authority closing is unavailable too, for both ports.
    const fresh = await makeWorld();
    const minted = await mintKey(fresh);
    fresh.keys.close();
    await expect(
      fresh.authority.revalidate({
        tenantId: TENANT,
        subject: { kind: 'service', id: minted.accountId },
        credentialId: minted.keyId,
        requiredOperation: 'models.read'
      })
    ).resolves.toMatchObject({ decision: 'unavailable', reason: 'key authority unavailable' });
    const authError = rejection(
      await fresh.authority
        .authenticate({ bearer: 'Bearer whatever-token-value' })
        .catch((e: unknown) => e)
    );
    expect(authError.kind).toBe('unavailable');
    expect(authError.code).toBe('machine_credential_unavailable');
  });

  it('an owner suspended between authentications fails the next authenticate distinctly', async () => {
    const world = await makeWorld();
    const { token } = await mintKey(world, { ownerUserId: 'colleague' });
    await expect(
      world.authority.authenticate({ bearer: `Bearer ${token}` })
    ).resolves.toMatchObject({ subjectKind: 'service' });

    await world.users.setUserStatus('colleague', 'suspended', FIXED_NOW.toISOString());
    const error = rejection(
      await world.authority.authenticate({ bearer: `Bearer ${token}` }).catch((e: unknown) => e)
    );
    expect(error.kind).toBe('invalid');
    expect(error.code).toBe('machine_credential_account_inactive');
  });

  it('without the key-service liveness reader the ADAPTER still re-reads and fails closed', async () => {
    // The adapter's own account re-read is the second line of defense: wire
    // a key service WITHOUT the accounts reader and a disabled account still
    // fails the next authentication, now with the distinct account code.
    const world = await makeWorld();
    const { accountId, token } = await mintKey(world);
    const bareKeys = new GatewayKeyService(world.keysStore, { now: () => world.clock.now });
    const bareAuthority = createMachineCredentialAuthority({
      keys: bareKeys,
      accounts: world.accounts.authority
    });
    await expect(bareAuthority.authenticate({ bearer: `Bearer ${token}` })).resolves.toMatchObject({
      subjectId: accountId
    });
    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      status: 'disabled'
    });
    const error = rejection(
      await bareAuthority.authenticate({ bearer: `Bearer ${token}` }).catch((e: unknown) => e)
    );
    expect(error.code).toBe('machine_credential_account_inactive');
  });
});

describe('machine credential replacement (§5)', () => {
  it('resolves the stored successor of a governed rotation, even past the deadline', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world);
    const rotated = await world.governed.rotate(MANAGER, keyId, { overlapHours: 1 });

    await expect(
      world.authority.resolveCredentialReplacement({
        tenantId: TENANT,
        subject: { kind: 'service', id: accountId },
        heldCredentialId: keyId
      })
    ).resolves.toMatchObject({
      decision: 'replace',
      heldCredentialId: keyId,
      replacement: { id: rotated.key.id }
    });

    world.clock.now = new Date(FIXED_NOW.getTime() + 3_600_000 + 1); // deadline passed
    await expect(
      world.authority.resolveCredentialReplacement({
        tenantId: TENANT,
        subject: { kind: 'service', id: accountId },
        heldCredentialId: keyId
      })
    ).resolves.toMatchObject({ decision: 'replace', replacement: { id: rotated.key.id } });
  });

  it('an unlinked or widening hand-over is a RECORDED recoverable rejection', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world);

    // No rotation yet: no link.
    const unlinked = await world.authority.resolveCredentialReplacement({
      tenantId: TENANT,
      subject: { kind: 'service', id: accountId },
      heldCredentialId: keyId
    });
    expect(unlinked).toMatchObject({ decision: 'rejected', reason: 'no_link', recorded: true });
    const auditEntry = world.keyAudit.entries.at(-1);
    expect(auditEntry).toMatchObject({
      tenantId: TENANT,
      actorUserId: null,
      actorKind: 'service',
      actorSubjectId: accountId,
      action: 'gateway.tenant_api_key.rotation_link_rejected',
      resourceId: keyId
    });
    expect(auditEntry?.payload).toMatchObject({
      held_credential_id: keyId,
      proposed_credential_id: null,
      reason: 'no_link',
      recoverable: true
    });
    // Recoverable in fact: rotate now and the same hand-over succeeds.
    const rotated = await world.governed.rotate(MANAGER, keyId, { overlapHours: 1 });
    await expect(
      world.authority.resolveCredentialReplacement({
        tenantId: TENANT,
        subject: { kind: 'service', id: accountId },
        heldCredentialId: keyId
      })
    ).resolves.toMatchObject({ decision: 'replace', replacement: { id: rotated.key.id } });

    // A widening successor (store-level link to a full-grant key): the held
    // key was narrowed at mint (models.read only) — wait: mintKey grants
    // ['models.read'] and the key inherits it, so wire a SUPERSET successor
    // via a second account grant dimension.
    const widened = await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read', 'models.write']
    });
    expect(widened.scopes).toEqual(['models.read', 'models.write']);
    const wide = await world.keys.create({
      tenantId: TENANT,
      serviceAccountId: accountId,
      name: 'wide'
    });
    // wide has NO scopes recorded (personal-path create) — that is
    // unrestricted on names: expansion against a restricted held key.
    await world.keyTransactor.within((tx) =>
      world.governedStore.markRotationDue(
        TENANT,
        accountId,
        keyId,
        new Date(world.clock.now.getTime() + 3_600_000).toISOString(),
        wide.key.id,
        tx
      )
    );
    await expect(
      world.authority.resolveCredentialReplacement({
        tenantId: TENANT,
        subject: { kind: 'service', id: accountId },
        heldCredentialId: keyId
      })
    ).resolves.toMatchObject({ decision: 'rejected', reason: 'scope_expansion', recorded: true });
    expect(world.keyAudit.entries.at(-1)?.payload).toMatchObject({
      reason: 'scope_expansion',
      recoverable: true
    });
  });

  it('a non-service subject or an unavailable key authority rejects without recording', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world);
    await expect(
      world.authority.resolveCredentialReplacement({
        tenantId: TENANT,
        subject: { kind: 'user', id: accountId },
        heldCredentialId: keyId
      })
    ).resolves.toMatchObject({
      decision: 'rejected',
      reason: 'subject_not_service',
      recorded: false
    });

    const closed = await makeWorld();
    const minted = await mintKey(closed);
    closed.keys.close();
    const rejected = await closed.authority.resolveCredentialReplacement({
      tenantId: TENANT,
      subject: { kind: 'service', id: minted.accountId },
      heldCredentialId: minted.keyId
    });
    expect(rejected).toMatchObject({
      decision: 'rejected',
      reason: 'key_authority_unavailable',
      recorded: false
    });
    expect(closed.keyAudit.entries).toHaveLength(1); // the create audit only
  });
});

describe('machine credential failure log (§5)', () => {
  it('records sanitized, bounded failures — never the token', async () => {
    const world = await makeWorld();
    const { token } = await mintKey(world);

    await world.authority
      .authenticate({ bearer: 'Bearer lkdg_invalid-token-value' })
      .catch(() => undefined);
    await world.authority.authenticate({ bearer: null }).catch(() => undefined);
    const serialized = JSON.stringify(world.failureLog.entries);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('lkdg_invalid-token-value');
    expect(world.failureLog.entries.length).toBeGreaterThanOrEqual(2);
    expect(world.failureLog.entries[0]).toMatchObject({
      phase: 'authenticate',
      code: 'gateway_key_invalid'
    });

    // Bounded ring: a flood cannot grow it past capacity.
    for (let i = 0; i < 600; i += 1) {
      await world.authority.authenticate({ bearer: null }).catch(() => undefined);
    }
    expect(world.failureLog.entries.length).toBeLessThanOrEqual(256);
    expect(world.failureLog.entries.at(-1)).toMatchObject({
      phase: 'authenticate',
      code: 'machine_credential_required'
    });
  });

  it('covers the revalidate and replacement phases with ids and codes only', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world);
    await world.authority.revalidate({
      tenantId: TENANT,
      subject: { kind: 'service', id: accountId },
      credentialId: keyId,
      requiredOperation: 'models.write' // not granted
    });
    await world.authority.resolveCredentialReplacement({
      tenantId: TENANT,
      subject: { kind: 'service', id: accountId },
      heldCredentialId: keyId // no link
    });
    const phases = world.failureLog.entries.map((entry) => entry.phase);
    expect(phases).toContain('revalidate');
    expect(phases).toContain('replacement');
    for (const entry of world.failureLog.entries) {
      expect(Object.keys(entry).sort()).toEqual([
        'at',
        'code',
        'credentialId',
        'phase',
        'subjectId',
        'tenantId'
      ]);
    }
  });
});

describe('machine credential live account ceiling enforcement', () => {
  it('enforces both account and key endpointScope/ipAllowlist in revalidate without turning disjoint or narrowed sets unrestricted', async () => {
    const world = await makeWorld();
    const { accountId, keyId } = await mintKey(world, {
      endpointScope: ['/v1/*'],
      ipAllowlist: ['10.0.0.0/8']
    });
    const subject = { kind: 'service' as const, id: accountId };

    // Narrow the account to a specific endpoint and IP inside the key's snapshot.
    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read'],
      endpointScope: ['/v1/chat'],
      modelScope: ['gpt-x'],
      workspaceScope: [],
      ipAllowlist: ['10.1.2.3']
    });

    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: keyId,
        requiredOperation: 'models.read',
        resource: { endpoint: '/v1/chat', remoteAddress: '10.1.2.3' }
      })
    ).resolves.toMatchObject({ decision: 'allow' });

    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: keyId,
        requiredOperation: 'models.read',
        resource: { endpoint: '/admin' }
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'endpoint_not_permitted' });

    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: keyId,
        requiredOperation: 'models.read',
        resource: { endpoint: '/v1/other' }
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'endpoint_not_permitted' });

    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: keyId,
        requiredOperation: 'models.read',
        resource: { remoteAddress: '8.8.8.8' }
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'address_not_permitted' });

    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: keyId,
        requiredOperation: 'models.read',
        resource: { remoteAddress: null }
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'address_not_permitted' });

    // Completely disjoint account vs key restrictions must deny everything.
    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read'],
      endpointScope: ['/v2/*'],
      modelScope: ['gpt-x'],
      workspaceScope: [],
      ipAllowlist: ['192.168.1.0/24']
    });
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: keyId,
        requiredOperation: 'models.read',
        resource: { endpoint: '/v2/chat' }
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'endpoint_not_permitted' });
    await expect(
      world.authority.revalidate({
        tenantId: TENANT,
        subject,
        credentialId: keyId,
        requiredOperation: 'models.read',
        resource: { remoteAddress: '192.168.1.5' }
      })
    ).resolves.toMatchObject({ decision: 'deny', reason: 'address_not_permitted' });
  });

  it('enforces live account ipAllowlist and endpointScope in authenticate after account tightening', async () => {
    const world = await makeWorld();
    const { accountId, token } = await mintKey(world, {
      endpointScope: ['/v1/*'],
      ipAllowlist: ['10.0.0.0/8']
    });

    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read'],
      endpointScope: ['/v1/chat'],
      modelScope: ['gpt-x'],
      workspaceScope: [],
      ipAllowlist: ['10.1.2.3']
    });

    await expect(
      world.authority.authenticate({
        bearer: `Bearer ${token}`,
        remoteAddress: '10.1.2.3',
        endpoint: '/v1/chat'
      })
    ).resolves.toMatchObject({ subjectId: accountId });

    const badIp = rejection(
      await world.authority
        .authenticate({
          bearer: `Bearer ${token}`,
          remoteAddress: '10.9.9.9',
          endpoint: '/v1/chat'
        })
        .catch((e: unknown) => e)
    );
    expect(badIp.code).toBe('machine_credential_ip_rejected');

    const badEndpoint = rejection(
      await world.authority
        .authenticate({
          bearer: `Bearer ${token}`,
          remoteAddress: '10.1.2.3',
          endpoint: '/v1/other'
        })
        .catch((e: unknown) => e)
    );
    expect(badEndpoint.code).toBe('machine_credential_endpoint_rejected');
  });

  it('enforces newly added account ipAllowlist and endpointScope in authenticate when key inherited empty restrictions', async () => {
    const world = await makeWorld();
    const { accountId, token } = await mintKey(world, {
      endpointScope: [],
      ipAllowlist: []
    });

    await world.accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'CI Bot',
      scopes: ['models.read'],
      endpointScope: ['/v1/*'],
      modelScope: ['gpt-x'],
      workspaceScope: [],
      ipAllowlist: ['10.0.0.0/8']
    });

    await expect(
      world.authority.authenticate({
        bearer: `Bearer ${token}`,
        remoteAddress: '10.1.2.3',
        endpoint: '/v1/chat'
      })
    ).resolves.toMatchObject({ subjectId: accountId });

    const badIp = rejection(
      await world.authority
        .authenticate({
          bearer: `Bearer ${token}`,
          remoteAddress: '8.8.8.8',
          endpoint: '/v1/chat'
        })
        .catch((e: unknown) => e)
    );
    expect(badIp.code).toBe('machine_credential_ip_rejected');

    const badEndpoint = rejection(
      await world.authority
        .authenticate({
          bearer: `Bearer ${token}`,
          remoteAddress: '10.1.2.3',
          endpoint: '/admin'
        })
        .catch((e: unknown) => e)
    );
    expect(badEndpoint.code).toBe('machine_credential_endpoint_rejected');
  });
});
