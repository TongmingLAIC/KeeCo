import { accountWorld, managementCookie } from './helpers/account-world.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';

import type { A2AOutboundService, A2ATransportPrincipal } from '@keeco/protocol-a2a';
import { buildApp } from '../apps/api/src/app.js';
// @ts-expect-error untyped plain-JS fixture by design
import { startIndependentPeer as startIndependentPeerUntyped } from './fixtures/protocols/a2a/peer-server.mjs';

/**
 * P25b closeout — the outbound half of the production assembly, end to end
 * over a REAL database: the a2a.manage-gated operator surface approves a
 * peer and seals its credential (ciphertext never returns), and the SAME
 * process then sends a real A2A message through the mounted outbound
 * service to an official-SDK independent peer that enforces the sealed
 * bearer. Revoking the approval kills the next send (no cache to wait out).
 */

interface IndependentPeer {
  url: string;
  cardJson: Record<string, unknown>;
  seen: {
    methods: readonly string[];
    auth: readonly (string | null)[];
    messages: readonly string[];
  };
  close(): Promise<void>;
}

function startIndependentPeer(options?: { bearer?: string | null }): Promise<IndependentPeer> {
  return startIndependentPeerUntyped(options) as Promise<IndependentPeer>;
}

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const PEER_ENDPOINTS = [
  { method: 'GET', url: '/api/v1/a2a-peers' },
  { method: 'POST', url: '/api/v1/a2a-peers/approve' },
  { method: 'POST', url: '/api/v1/a2a-peers/update?id=peer-1' },
  { method: 'POST', url: '/api/v1/a2a-peers/revoke?id=peer-1' },
  { method: 'POST', url: '/api/v1/a2a-peers/credentials?id=peer-1' },
  { method: 'POST', url: '/api/v1/a2a-peers/credentials/delete?id=peer-1' }
] as const;

describe('a2a peer management wiring without a database', () => {
  it('leaves the surface unregistered (honest 404)', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    for (const endpoint of PEER_ENDPOINTS) {
      const response = await built.app.inject({ method: endpoint.method, url: endpoint.url });
      expect(response.statusCode).toBe(404);
    }
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('a2a outbound half (PostgreSQL + sealed credentials + independent peer)', () => {
  it('manages approvals and credentials, then sends and revokes for real', async () => {
    const { built, config, identity, accounts } = await accountWorld(cleanup, 'a2a_peer', {
      secrets: { masterKey: randomBytes(32).toString('base64') }
    });
    const runId = randomBytes(4).toString('hex');
    const peerIdUnderTest = `independent-${runId}`;
    const admin = await identity.createUser({
      email: `a2a-peers-${runId}@example.com`,
      displayName: 'A2A Peer Admin',
      password: 'a2a-peers-password-1',
      roles: ['tenant_admin']
    });
    const login = await accounts.login({
      email: `a2a-peers-${runId}@example.com`,
      password: 'a2a-peers-password-1',
      ip: null,
      userAgent: null
    });
    if (!login) throw new Error('test login failed');
    const cookie = await managementCookie(
      built.app,
      `${config.identity.cookieName}=${login.token}`,
      'a2a-peers-password-1',
      'local'
    );

    const denied = await built.app.inject({ url: '/api/v1/a2a-peers' });
    expect(denied.statusCode).toBe(401);
    expect(denied.json().error.code).toBe('E100002');

    const empty = await built.app.inject({
      url: '/api/v1/a2a-peers',
      headers: { cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(empty.statusCode).toBe(200);
    expect(
      (empty.json().data as { peerId: string }[]).some((entry) => entry.peerId === peerIdUnderTest)
    ).toBe(false);

    // The independent official-SDK peer, enforcing the sealed bearer.
    const peerBearer = `Bearer a2a-peer-token-${runId}`;
    const peer = await startIndependentPeer({ bearer: peerBearer });
    cleanup.push(() => peer.close());
    const peerId = peerIdUnderTest;

    const approvePayload = {
      peerId,
      baseUrl: peer.url,
      cardJson: peer.cardJson,
      cardVersion: 'independent-1'
    };
    const approved = await built.app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/approve',
      headers: { cookie, 'x-keeco-credential-audience': 'management' },
      payload: approvePayload
    });
    expect(approved.statusCode).toBe(201);
    expect(approved.json().revision).toBe(1);
    expect(approved.json().live).toBe(true);

    // Same-facts re-approval is idempotent: same revision, no bump.
    const reapproved = await built.app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/approve',
      headers: { cookie, 'x-keeco-credential-audience': 'management' },
      payload: approvePayload
    });
    expect(reapproved.statusCode).toBe(201);
    expect(reapproved.json().revision).toBe(1);

    // Sealing the credential returns metadata only — never the header value.
    const sealed = await built.app.inject({
      method: 'POST',
      url: `/api/v1/a2a-peers/credentials?id=${peerId}`,
      headers: { cookie, 'x-keeco-credential-audience': 'management' },
      payload: { headers: { authorization: peerBearer } }
    });
    expect(sealed.statusCode).toBe(201);
    const sealedBody = sealed.json();
    expect(isEntityId(sealedBody.credentialRef)).toBe(true);
    expect(sealedBody.origin).toBe(new URL(peer.url).origin);
    expect(JSON.stringify(sealedBody)).not.toContain(peerBearer);

    const outbound = built.runtime.context.a2aProtocol.outbound;
    if (!(outbound instanceof Object)) throw new Error('outbound half is not mounted');
    const principal: A2ATransportPrincipal = {
      kind: 'user',
      id: admin.id,
      tenantId: 'local',
      workspaceId: 'default',
      authenticatedBy: 'http-session'
    };
    const service: A2AOutboundService = outbound;

    // The real send: unseal -> pinned origin -> official client -> peer.
    const sent = await service.send({
      peerId,
      principal,
      messageId: `e2e-${runId}`,
      text: 'hello from the sealed outbound half'
    });
    // The independent peer completes tasks instantly: a settled task (not
    // unknown, not a refusal) is the proof the sealed credential traveled.
    expect(sent.outcome).toBe('task');
    expect(peer.seen.messages).toContain(`e2e-${runId}`);
    expect(peer.seen.auth).toContain(peerBearer);

    // Revocation is immediate: the next send is refused before any wire.
    const revoked = await built.app.inject({
      method: 'POST',
      url: `/api/v1/a2a-peers/revoke?id=${peerId}`,
      headers: { cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(revoked.statusCode).toBe(200);
    await expect(
      service.send({
        peerId,
        principal,
        messageId: `e2e-after-revoke-${runId}`,
        text: 'must not travel'
      })
    ).rejects.toThrow();
    expect(peer.seen.messages).not.toContain(`e2e-after-revoke-${runId}`);
  }, 60_000);
});
