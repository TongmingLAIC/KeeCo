import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { newEntityId } from '@keeco/ids';
import { PairingAuthority } from '@keeco/interaction-node';
import { hashSessionToken, LoginDeviceError } from '@keeco/identity';
import type { SessionPrincipal } from '../../apps/api/src/session-auth.js';
import {
  registerInteractionNodeAdminRoutes,
  revokePairedNodesOfDevice
} from '../../apps/api/src/interaction-node-admin.js';

/**
 * WP10 node-pairing admin surface — the owner-facing HTTP face
 * over the PairingAuthority. Route-level truths worth locking:
 *
 *   - every owner-scoped route keys on the session's authoritative accountId
 *     (403 without one, never a body-supplied account);
 *   - the consume route is session-less BY DESIGN: the single-use expiring
 *     code is the entitlement, the plaintext secret travels exactly once,
 *     unknown vs expired codes are 404 vs 410 with no other oracle;
 *   - revoke answers 404 for unknown AND foreign nodes (indistinguishable);
 *   - an onPaired bookkeeping failure never undoes the durable pairing.
 */

const OWN = 'acct_own_1';
const FOREIGN = 'acct_foreign_1';
const AUTHORITY_DOMAIN = 'keeco-node-admin-test';

let server: FastifyInstance;
let principal: SessionPrincipal | null;
let pairedEvents: Array<{ nodeId: string; ip: string; userAgent?: string | undefined }>;
let onPairedFailure: Error | null;
let fakeNow: number;

beforeEach(async () => {
  principal = { user: { id: 'user_own_1' }, accountId: OWN } as unknown as SessionPrincipal;
  pairedEvents = [];
  onPairedFailure = null;
  fakeNow = 1_700_000_000_000;
  server = Fastify({ logger: false });
  server.decorateRequest('sessionPrincipal', null);
  server.addHook('onRequest', async (request) => {
    request.sessionPrincipal = principal;
  });
  registerInteractionNodeAdminRoutes(server, {
    authority: new PairingAuthority(),
    authorityDomain: AUTHORITY_DOMAIN,
    now: () => fakeNow,
    onPaired: async (input) => {
      if (onPairedFailure) throw onPairedFailure;
      pairedEvents.push({ nodeId: input.claims.nodeId, ip: input.ip, userAgent: input.userAgent });
    }
  });
  await server.ready();
});

afterEach(async () => {
  await server.close();
});

async function issue(overrides: Record<string, unknown> = {}) {
  const response = await server.inject({
    method: 'POST',
    url: '/api/v1/interactions/node-pairings',
    payload: {
      kinds: ['browser'],
      providers: ['playwright'],
      ...overrides
    }
  });
  return response;
}

describe('node admin routes — WP10 pairing surface', () => {
  it('refuses every owner-scoped route without an authoritative accountId', async () => {
    principal = null;
    expect((await issue()).statusCode).toBe(403);
    expect(
      (await server.inject({ method: 'GET', url: '/api/v1/interactions/nodes' })).statusCode
    ).toBe(403);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/interactions/nodes/' + newEntityId() + '/revoke',
          payload: { reason: 'x' }
        })
      ).statusCode
    ).toBe(403);
  });

  it('issues a single-use code, hands the secret exactly once, fires onPaired', async () => {
    const issued = await issue({ ttlMs: 60_000 });
    expect(issued.statusCode).toBe(201);
    const { code } = issued.json();
    expect(typeof code).toBe('string');
    expect(code.length).toBeGreaterThanOrEqual(6);

    const nodeId = newEntityId();
    const consumed = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code, nodeId }
    });
    expect(consumed.statusCode).toBe(200);
    const body = consumed.json();
    expect(body.claims.nodeId).toBe(nodeId);
    expect(body.claims.accountId).toBe(OWN);
    expect(body.claims.authorityDomain).toBe(AUTHORITY_DOMAIN);
    expect(typeof body.secret).toBe('string');
    expect(body.secret.length).toBeGreaterThanOrEqual(32);
    expect(pairedEvents).toEqual([
      { nodeId, ip: expect.any(String), userAgent: expect.anything() }
    ]);

    // Single use: the SAME code never issues again (404 — it is gone, and a
    // prober learns nothing about other codes).
    const replay = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code, nodeId: newEntityId() }
    });
    expect(replay.statusCode).toBe(404);

    // And the account sees its node.
    const nodes = await server.inject({ method: 'GET', url: '/api/v1/interactions/nodes' });
    expect(nodes.statusCode).toBe(200);
    expect(nodes.json().nodes.map((node: { nodeId: string }) => node.nodeId)).toContain(nodeId);
  });

  it('unknown code 404, expired code 410 — and nothing else about either', async () => {
    const unknown = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: 'ZZZZZZZZ', nodeId: newEntityId() }
    });
    expect(unknown.statusCode).toBe(404);

    const expired = await issue({ ttlMs: 1_000 });
    fakeNow += 2_000;
    const gone = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: expired.json().code, nodeId: newEntityId() }
    });
    expect(gone.statusCode).toBe(410);
  });

  it('onPaired bookkeeping failure never undoes the durable pairing', async () => {
    onPairedFailure = new Error('login-device write blew up');
    const issued = await issue();
    const nodeId = newEntityId();
    const consumed = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: issued.json().code, nodeId }
    });
    expect(consumed.statusCode).toBe(200);
    const nodes = await server.inject({ method: 'GET', url: '/api/v1/interactions/nodes' });
    expect(nodes.json().nodes.map((node: { nodeId: string }) => node.nodeId)).toContain(nodeId);
  });

  it('a blocked device REFUSES the pairing and kills the fresh credential', async () => {
    // The block is the newer decision about the device and outranks a pairing
    // code issued before it: consume answers 403 device_blocked and the
    // already-durable credential is revoked, not silently live.
    onPairedFailure = new LoginDeviceError('DEVICE_BLOCKED');
    const issued = await issue();
    const nodeId = newEntityId();
    const consumed = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: issued.json().code, nodeId }
    });
    expect(consumed.statusCode).toBe(403);
    expect(consumed.json().error.code).toBe('device_blocked');
    const nodes = (await server.inject({ method: 'GET', url: '/api/v1/interactions/nodes' })).json()
      .nodes as Array<{
      nodeId: string;
      revokedAt: number | null;
      revocationReason: string | null;
    }>;
    const entry = nodes.find((node) => node.nodeId === nodeId);
    expect(entry).toBeDefined();
    expect(entry!.revokedAt).not.toBeNull();
    expect(entry!.revocationReason).toBe('device_blocked');
  });

  it('revoke: 404 for unknown and foreign nodes, then the credential is dead', async () => {
    // A node paired under a FOREIGN account (simulate by re-keying the
    // principal for the issue/consume only).
    principal = {
      user: { id: 'user_foreign_1' },
      accountId: FOREIGN
    } as unknown as SessionPrincipal;
    const foreignIssued = await issue();
    const foreignNodeId = newEntityId();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/interactions/node-pairings/consume',
          payload: { code: foreignIssued.json().code, nodeId: foreignNodeId }
        })
      ).statusCode
    ).toBe(200);
    // The consume route is session-less, so keying back affects only the
    // owner-scoped routes below.
    principal = { user: { id: 'user_own_1' }, accountId: OWN } as unknown as SessionPrincipal;

    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/interactions/nodes/' + foreignNodeId + '/revoke',
          payload: { reason: 'not mine' }
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/interactions/nodes/' + newEntityId() + '/revoke',
          payload: { reason: 'no such node' }
        })
      ).statusCode
    ).toBe(404);

    const ownIssued = await issue();
    const ownNodeId = newEntityId();
    await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: ownIssued.json().code, nodeId: ownNodeId }
    });
    const revoked = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/nodes/' + ownNodeId + '/revoke',
      payload: { reason: 'test revoke' }
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().revoked).toBe(true);
    const nodes = (await server.inject({ method: 'GET', url: '/api/v1/interactions/nodes' })).json()
      .nodes as Array<{ nodeId: string; revokedAt: number | null }>;
    const entry = nodes.find((node) => node.nodeId === ownNodeId);
    expect(entry?.revokedAt).not.toBeNull();
  });

  it('scopes the listing to the caller account only', async () => {
    const ownIssued = await issue();
    const ownNodeId = newEntityId();
    await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: ownIssued.json().code, nodeId: ownNodeId }
    });
    const nodes = (await server.inject({ method: 'GET', url: '/api/v1/interactions/nodes' })).json()
      .nodes as Array<{ nodeId: string }>;
    expect(nodes.length).toBe(1);
    expect(nodes[0]!.nodeId).toBe(ownNodeId);
  });

  it('refuses cross-account nodeId overwrite with 409 without mutating the owner credential or leaking foreign claims', async () => {
    const victimDevice = newEntityId();
    const attackerDevice = newEntityId();
    const sharedNodeId = newEntityId();

    const ownIssued = await issue({
      deviceId: victimDevice,
      kinds: ['browser'],
      providers: ['playwright']
    });
    const ownConsumed = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: ownIssued.json().code, nodeId: sharedNodeId }
    });
    expect(ownConsumed.statusCode).toBe(200);

    // Foreign account issues its own valid pairing code and attempts to bind the same nodeId.
    principal = {
      user: { id: 'user_foreign_1' },
      accountId: FOREIGN
    } as unknown as SessionPrincipal;
    const foreignIssued = await issue({
      deviceId: attackerDevice,
      kinds: ['computer'],
      providers: ['desktop']
    });
    const hijack = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: foreignIssued.json().code, nodeId: sharedNodeId }
    });
    expect(hijack.statusCode).toBe(409);
    expect(hijack.json().error.code).toBe('node_id_conflict');

    // Foreign account must not own the node.
    const foreignNodes = (
      await server.inject({ method: 'GET', url: '/api/v1/interactions/nodes' })
    ).json().nodes as Array<{ nodeId: string }>;
    expect(foreignNodes).toEqual([]);

    // Original owner keeps its exact claims and can still revoke the node.
    principal = { user: { id: 'user_own_1' }, accountId: OWN } as unknown as SessionPrincipal;
    const ownNodes = (
      await server.inject({ method: 'GET', url: '/api/v1/interactions/nodes' })
    ).json().nodes as Array<{ nodeId: string; deviceId: string; providers: string[] }>;
    expect(ownNodes).toHaveLength(1);
    expect(ownNodes[0]!.nodeId).toBe(sharedNodeId);
    expect(ownNodes[0]!.deviceId).toBe(victimDevice);
    expect(ownNodes[0]!.providers).toEqual(['playwright']);
  });

  it('refuses reusing a revoked nodeId with 409 instead of resurrecting it', async () => {
    const nodeId = newEntityId();
    const first = await issue();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/interactions/node-pairings/consume',
          payload: { code: first.json().code, nodeId }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/api/v1/interactions/nodes/${nodeId}/revoke`,
          payload: { reason: 'device_blocked' }
        })
      ).statusCode
    ).toBe(200);

    const second = await issue();
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: second.json().code, nodeId }
    });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().error.code).toBe('node_id_conflict');

    const nodes = (await server.inject({ method: 'GET', url: '/api/v1/interactions/nodes' })).json()
      .nodes as Array<{
      nodeId: string;
      revokedAt: number | null;
      revocationReason: string | null;
    }>;
    const entry = nodes.find((node) => node.nodeId === nodeId);
    expect(entry?.revokedAt).not.toBeNull();
    expect(entry?.revocationReason).toBe('device_blocked');
  });

  it('does not leak nodeId existence when an invalid pairing code is presented', async () => {
    const nodeId = newEntityId();
    const issued = await issue();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/interactions/node-pairings/consume',
          payload: { code: issued.json().code, nodeId }
        })
      ).statusCode
    ).toBe(200);

    const probe = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/node-pairings/consume',
      payload: { code: 'ZZZZZZZZ', nodeId }
    });
    expect(probe.statusCode).toBe(404);
    expect(probe.json().error.code).toBe('pairing_mismatch');
  });
});

describe('revokePairedNodesOfDevice — block ↔ credential linkage', () => {
  /** Pair one node under `deviceId` and return its nodeId. */
  async function pairNode(authority: PairingAuthority, accountId: string, deviceId: string) {
    const issued = await authority.issuePairing({
      accountId,
      deviceId,
      kinds: ['browser'],
      providers: ['playwright'],
      authorityDomain: AUTHORITY_DOMAIN,
      ttlMs: 60_000,
      now: 1_700_000_000_000
    });
    const nodeId = newEntityId();
    const consumed = await authority.consumePairing({
      code: issued.code,
      nodeId,
      now: 1_700_000_000_000
    });
    if (consumed.status !== 'issued') throw Error('pairing failed: ' + consumed.reason);
    return nodeId;
  }

  it("blocks kill EVERY live credential of the device and no one else's", async () => {
    const authority = new PairingAuthority();
    // Re-pairing reuses deviceId with fresh nodeIds — both must die.
    const sharedDevice = newEntityId();
    const nodeA = await pairNode(authority, OWN, sharedDevice);
    const nodeB = await pairNode(authority, OWN, sharedDevice);
    const otherDevice = newEntityId();
    const nodeC = await pairNode(authority, OWN, otherDevice);

    const revoked = await revokePairedNodesOfDevice(
      authority,
      {
        accountId: OWN,
        deviceKeyHash: hashSessionToken(sharedDevice)
      },
      { now: 1_700_000_100_000 }
    );
    expect(new Set(revoked)).toEqual(new Set([nodeA, nodeB]));

    const nodes = authority.accountNodes(OWN);
    for (const nodeId of [nodeA, nodeB]) {
      const entry = nodes.find((node) => node.claims.nodeId === nodeId);
      expect(entry?.revokedAt).toBe(1_700_000_100_000);
      expect(entry?.revocationReason).toBe('device_blocked');
    }
    const survivor = nodes.find((node) => node.claims.nodeId === nodeC);
    expect(survivor?.revokedAt).toBeNull();
  });

  it('already-revoked nodes keep their original revocation facts', async () => {
    const authority = new PairingAuthority();
    const deviceId = newEntityId();
    const nodeA = await pairNode(authority, OWN, deviceId);
    const nodeB = await pairNode(authority, OWN, deviceId);
    // Manually revoked before the block, with its own reason.
    expect(
      await authority.revoke({ nodeId: nodeA, reason: 'manual offboard', now: 1_700_000_050_000 })
    ).toBe(true);

    const revoked = await revokePairedNodesOfDevice(
      authority,
      {
        accountId: OWN,
        deviceKeyHash: hashSessionToken(deviceId)
      },
      { now: 1_700_000_100_000 }
    );
    expect(revoked).toEqual([nodeB]);
    const nodes = authority.accountNodes(OWN);
    const prior = nodes.find((node) => node.claims.nodeId === nodeA)!;
    expect(prior.revokedAt).toBe(1_700_000_050_000);
    expect(prior.revocationReason).toBe('manual offboard');
  });

  it('a hash no device paired under is a no-op', async () => {
    const authority = new PairingAuthority();
    const deviceId = newEntityId();
    await pairNode(authority, OWN, deviceId);
    const revoked = await revokePairedNodesOfDevice(
      authority,
      {
        accountId: OWN,
        deviceKeyHash: hashSessionToken(newEntityId())
      },
      { now: 1_700_000_100_000 }
    );
    expect(revoked).toEqual([]);
    expect(authority.accountNodes(OWN).every((node) => node.revokedAt === null)).toBe(true);
  });

  it('never throws: a failed revocation warns and the loop continues', async () => {
    const deviceId = newEntityId();
    const nodeIds = [newEntityId(), newEntityId()];
    let calls = 0;
    const warnings: string[] = [];
    const authority = {
      accountNodes: () =>
        nodeIds.map((nodeId) => ({
          claims: {
            nodeId,
            deviceId,
            accountId: OWN,
            kinds: ['browser'] as const,
            providers: ['playwright'] as const,
            authorityDomain: AUTHORITY_DOMAIN
          },
          revokedAt: null,
          revocationReason: null
        })),
      revoke: () => {
        calls += 1;
        // First node's store write fails; the second still gets revoked.
        return calls === 1 ? Promise.reject(new Error('store down')) : Promise.resolve(true);
      }
    } as unknown as PairingAuthority;
    const revoked = await revokePairedNodesOfDevice(
      authority,
      { accountId: OWN, deviceKeyHash: hashSessionToken(deviceId) },
      { now: 1_700_000_100_000, onWarn: (message) => warnings.push(message) }
    );
    expect(revoked).toEqual([nodeIds[1]]);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain(nodeIds[0]!);
    expect(warnings[0]).toContain('store down');
  });
});
