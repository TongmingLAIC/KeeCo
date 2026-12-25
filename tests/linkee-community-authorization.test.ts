import { expect, it, vi } from 'vitest';
import { credentialKey, InMemoryCredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { LinkeeCommunity } from '@keeco/plugins/linkee-community';

const primary = 'https://linkee.ac.cn';
const primaryOps = 'https://ops.linkee.ac.cn';

function mockFetch(handler: (path: string) => Response) {
  const remote = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input) => handler(new URL(String(input)).pathname));
  return remote;
}

function seededService(expiredAttempt: boolean) {
  const vault = new InMemoryCredentialStore();
  const actor = { tenantId: newEntityId(), subjectId: newEntityId() };
  const service = new LinkeeCommunity({ origin: primary }, vault, new AbortController().signal);
  const key = credentialKey('linkee-community', actor.subjectId);
  const attempt = {
    requestId: 'request_' + 'a'.repeat(64),
    expiresAt: new Date(Date.now() + (expiredAttempt ? -60_000 : 600_000)).toISOString(),
    secret: 'lkdevice_' + 'b'.repeat(64),
    origin: primaryOps
  };
  return {
    service,
    vault,
    actor,
    key,
    attempt,
    seed: async () => {
      await vault.modifyRecord(actor.tenantId, key, () => ({
        attempt,
        notice: null,
        seed: 's'.repeat(64),
        origin: primaryOps,
        session: null,
        invalid: false,
        pending: []
      }));
    }
  };
}

it('asks the community to redeem a locally expired attempt before discarding it', async () => {
  const world = seededService(true);
  const user = { id: newEntityId(), username: 'author' };
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const tokenCalls: unknown[] = [];
  const remote = mockFetch((path) => {
    if (path === '/api/keeco/token') {
      tokenCalls.push(path);
      return Response.json({
        connectionId: newEntityId(),
        user,
        expiresAt: future,
        accessExpiresAt: future,
        accessToken: 'lkaccess_' + 'c'.repeat(64),
        refreshToken: 'lkrefresh_' + 'd'.repeat(64)
      });
    }
    if (path === '/api/keeco/identity')
      return Response.json({ user, canPublish: true, token: { scopes: [] } });
    throw new Error('unexpected community call ' + path);
  });
  try {
    await world.seed();
    const status = await world.service.status(world.actor);
    expect(status.authorizationRequest).toBeNull();
    expect(status.authorizationNotice).toBeNull();
    expect(status.account).toEqual(user);
    expect(tokenCalls).toHaveLength(1);
    expect(status).toMatchObject({
      authorization: { state: 'verified' },
      expiresAt: future
    });
  } finally {
    remote.mockRestore();
    await world.service.close();
  }
});

it('clears a locally expired attempt only once the community rejects the grant', async () => {
  const world = seededService(true);
  const remote = mockFetch((path) => {
    if (path === '/api/keeco/token') return new Response(null, { status: 410 });
    throw new Error('unexpected community call ' + path);
  });
  try {
    await world.seed();
    const status = await world.service.status(world.actor);
    expect(status).toMatchObject({
      authorizationNotice: 'expired',
      authorizationRequest: null,
      account: null
    });
    expect(await world.vault.readRecord(world.actor.tenantId, world.key)).toMatchObject({
      attempt: null,
      notice: 'expired',
      session: null
    });
  } finally {
    remote.mockRestore();
    await world.service.close();
  }
});

it('surfaces an unreachable community while a pending attempt cannot be verified', async () => {
  const world = seededService(false);
  const remote = mockFetch(() => new Response(null, { status: 503 }));
  try {
    await world.seed();
    const status = await world.service.status(world.actor);
    expect(status.authorizationNotice).toBe('unreachable');
    expect(status.authorizationRequest).toMatchObject({ url: expect.stringContaining('keeco=') });
    expect(await world.vault.readRecord(world.actor.tenantId, world.key)).toMatchObject({
      attempt: world.attempt,
      notice: null
    });
  } finally {
    remote.mockRestore();
    await world.service.close();
  }
});
