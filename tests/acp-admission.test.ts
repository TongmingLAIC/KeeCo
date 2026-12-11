import { describe, expect, it } from 'vitest';
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import type { SessionNotification } from '@agentclientprotocol/sdk';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import {
  AcpAdmissionAuthority,
  AcpAgentRole,
  InMemoryAcpProtocolStore,
  admissionPrincipalOf,
  executionPrincipalFromTransport,
  isAcpAdmissionSubject,
  type AcpAuthorizationPort,
  type AcpObservationSink,
  type AcpTransportPrincipal
} from '@keeco/protocol-acp';

/**
 * P25c round 3, item 3 — C4 admission (P01c §4 ACP): a stdio connection is
 * NOT trusted because it is a local process. The trusted host mints an
 * opaque, out-of-band admission handle; the handle never travels the
 * protocol stream, binds to exactly ONE connection, expires, and is
 * re-validated on EVERY session operation. These tests cover the authority
 * in isolation and the agent role over the SDK loopback (real ndjson
 * codec pair, no network, deterministic test model only).
 */

const SUBJECT = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1',
  credentialRefs: ['model-provider-key'],
  sessionRef: 'session-42'
} as const;

describe('AcpAdmissionAuthority (host-minted, protocol-stream-unforgeable handles)', () => {
  it('mints opaque handles and resolves them to the frozen subject', () => {
    const authority = new AcpAdmissionAuthority();
    const grant = authority.mint({ subject: SUBJECT });
    // Opaque: not the subject id, not guessable, base64url random.
    expect(grant.handle).not.toContain(SUBJECT.id);
    expect(grant.handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(grant.subject).toEqual(SUBJECT);
    // Frozen: nothing downstream can edit the admitted subject.
    expect(() => {
      (grant.subject as { id: string }).id = 'user-mallory';
    }).toThrow();
    expect(admissionPrincipalOf(grant)).toEqual({
      kind: 'user',
      id: 'user-alice',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1'
    } satisfies AcpTransportPrincipal);
    expect(isAcpAdmissionSubject(SUBJECT)).toBe(true);
    expect(isAcpAdmissionSubject({ kind: 'daemon', id: '', tenantId: '', workspaceId: '' })).toBe(
      false
    );
  });

  it('claims once, binds to exactly one connection, revalidates every call', () => {
    const authority = new AcpAdmissionAuthority();
    const grant = authority.mint({ subject: SUBJECT });
    const first = authority.claim(grant.handle);
    expect(first.ok).toBe(true);
    // A claimed-but-unbound handle authorizes NO connection.
    expect(authority.revalidate(grant.handle, 'conn-1')).toMatchObject({
      ok: false,
      reason: 'connection-mismatch'
    });
    expect(authority.bind(grant.handle, 'conn-1').ok).toBe(true);
    expect(authority.revalidate(grant.handle, 'conn-1').ok).toBe(true);
    // Another connection presenting the same handle: refused.
    expect(authority.revalidate(grant.handle, 'conn-2')).toMatchObject({
      ok: false,
      reason: 'connection-mismatch'
    });
    // The single claim is consumed.
    expect(authority.claim(grant.handle)).toMatchObject({ ok: false, reason: 'already-claimed' });
  });

  it('refuses unknown, expired and revoked handles with distinct honest reasons', () => {
    let clock = 1_000_000;
    const authority = new AcpAdmissionAuthority({ now: () => new Date(clock) });
    expect(authority.claim('not-a-handle')).toMatchObject({ ok: false, reason: 'unknown-handle' });

    const grant = authority.mint({ subject: SUBJECT, ttlMs: 10_000 });
    clock += 10_001;
    expect(authority.claim(grant.handle)).toMatchObject({ ok: false, reason: 'expired' });

    const live = authority.mint({ subject: SUBJECT });
    authority.claim(live.handle);
    authority.revoke(live.handle);
    // Revocation removes eagerly — the handle is dead, never re-usable.
    expect(authority.claim(live.handle)).toMatchObject({ ok: false, reason: 'unknown-handle' });
    expect(authority.revalidate(live.handle, 'any')).toMatchObject({
      ok: false,
      reason: 'unknown-handle'
    });
  });

  it('enforces the live-grant bound and sweeps expired entries', () => {
    let clock = 1_000_000;
    const authority = new AcpAdmissionAuthority({
      now: () => new Date(clock),
      maxLiveGrants: 2,
      defaultTtlMs: 5_000
    });
    authority.mint({ subject: SUBJECT });
    authority.mint({ subject: SUBJECT });
    expect(() => authority.mint({ subject: SUBJECT })).toThrow(/live grant bound/);
    clock += 5_001;
    expect(authority.sweep()).toBe(2);
    expect(() => authority.mint({ subject: SUBJECT })).not.toThrow();
  });

  it('refuses binding a claimed handle once it has expired', () => {
    let clock = 1_000_000;
    const authority = new AcpAdmissionAuthority({ now: () => new Date(clock) });
    const grant = authority.mint({ subject: SUBJECT, ttlMs: 10_000 });
    expect(authority.claim(grant.handle).ok).toBe(true);
    clock += 10_000;
    expect(authority.bind(grant.handle, 'conn-expired')).toMatchObject({
      ok: false,
      reason: 'expired'
    });
    expect(authority.revalidate(grant.handle, 'conn-expired')).toMatchObject({
      ok: false,
      reason: 'connection-mismatch'
    });
  });

  it('reclaims expired grants on demand before enforcing maxLiveGrants', () => {
    let clock = 1_000_000;
    const authority = new AcpAdmissionAuthority({
      now: () => new Date(clock),
      maxLiveGrants: 2,
      defaultTtlMs: 5_000
    });
    const first = authority.mint({ subject: SUBJECT });
    authority.mint({ subject: SUBJECT });
    clock += 5_000;
    // Without calling sweep() manually, expired grants must not wedge minting.
    const fresh = authority.mint({ subject: SUBJECT });
    expect(authority.claim(first.handle)).toMatchObject({ ok: false, reason: 'unknown-handle' });
    expect(authority.claim(fresh.handle).ok).toBe(true);
  });

  it('rejects ttlMs values that overflow Date into an immortal Invalid Date', () => {
    const authority = new AcpAdmissionAuthority({ now: () => new Date(1_700_000_000_000) });
    expect(() => authority.mint({ subject: SUBJECT, ttlMs: 1e16 })).toThrow(/expiration/i);
  });

  it('rejects invalid constructor options instead of silently disabling bounds', () => {
    expect(() => new AcpAdmissionAuthority({ maxLiveGrants: Number.NaN })).toThrow(/maxLiveGrants/);
    expect(() => new AcpAdmissionAuthority({ maxLiveGrants: 0 })).toThrow(/maxLiveGrants/);
    expect(() => new AcpAdmissionAuthority({ defaultTtlMs: 0 })).toThrow(/defaultTtlMs/);
    expect(() => new AcpAdmissionAuthority({ defaultTtlMs: Number.POSITIVE_INFINITY })).toThrow(
      /defaultTtlMs/
    );
  });

  it('fails closed when the clock returns an invalid Date', () => {
    let validClock = true;
    const authority = new AcpAdmissionAuthority({
      now: () => (validClock ? new Date(1_000_000) : new Date(Number.NaN))
    });
    const grant = authority.mint({ subject: SUBJECT, ttlMs: 10_000 });
    expect(authority.claim(grant.handle).ok).toBe(true);
    expect(authority.bind(grant.handle, 'conn-1').ok).toBe(true);
    validClock = false;
    expect(authority.revalidate(grant.handle, 'conn-1')).toMatchObject({
      ok: false,
      reason: 'expired'
    });
  });
});

/** Harness pieces shared with tests/acp-protocol.test.ts (kept local here). */
const DUMMY_MODEL = {
  id: 'admission-test-model',
  async generate() {
    return { content: 'admission-loopback-reply', toolCalls: [] };
  }
};

function makeRole(options: {
  admission: { authority: AcpAdmissionAuthority; required?: boolean } | null;
  observe?: AcpObservationSink;
}): AcpAgentRole {
  const runStore = new InMemoryRunStore();
  const runService = new AgentRunService({
    store: runStore,
    targets: [new LocalTrustedTarget(DUMMY_MODEL, builtinTestCapabilities())],
    authority: 'acp-admission-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w1',
    leaseTtlMs: 60_000
  });
  return new AcpAgentRole({
    authorization: {
      async authenticate() {
        // Deliberately unusable: with admission, metadata NEVER resolves a
        // principal (a local process is not a principal by itself).
        return null;
      },
      async authorize() {
        return { allowed: true };
      },
      executionPrincipalOf: executionPrincipalFromTransport
    } satisfies AcpAuthorizationPort,
    runService,
    runStore,
    protocolStore: new InMemoryAcpProtocolStore(),
    history: null,
    executionScope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    ...(options.admission ? { admission: options.admission } : {}),
    ...(options.observe ? { observe: options.observe } : {}),
    config: {
      agentInfo: { name: 'keeco-acp-admission-test', version: '0.0.0' },
      profile: { agentKey: 'acp-admission-test', tools: ['test.echo'], agent: null },
      pollIntervalMs: 20,
      kickExecution: () => void runService.drain(50)
    }
  });
}

type RpcOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: number | undefined; data: unknown; message: string };

/** Data of a REFUSED rpc outcome (asserts the refusal first). */
function rpcDataOf(outcome: RpcOutcome): unknown {
  if (outcome.ok) throw new Error('expected the request to be refused, but it succeeded');
  return outcome.data;
}

interface Loopback {
  readonly agentConnection: Awaited<ReturnType<AcpAgentRole['openConnection']>>;
  request(method: string, params: unknown): Promise<RpcOutcome>;
  initialize(): Promise<RpcOutcome>;
  close(): Promise<void>;
}

/**
 * SDK-loopback over in-process byte pipes (identical codec pair to the real
 * stdio path). Every protocol byte the agent sees arrives through ndjson —
 * proving the admission handle itself could not have traveled this stream.
 */
async function openAdmittedLoopback(role: AcpAgentRole, handle: string): Promise<Loopback> {
  const agentConnection = await role.openConnection({
    transport: 'stdio:loopback',
    metadata: {},
    admission: { handle }
  });
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  agentConnection.serve(ndJsonStream(agentToClient.writable, clientToAgent.readable));
  const updates: SessionNotification[] = [];
  const app = client({ name: 'acp-admission-test-client' });
  app.onNotification(methods.client.session.update, (ctx) => {
    updates.push(ctx.params);
  });
  const clientConn = app.connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
  const request = async (method: string, params: unknown) => {
    try {
      return { ok: true as const, result: await clientConn.agent.request(method, params) };
    } catch (error) {
      const candidate = error as { code?: unknown; message?: unknown; data?: unknown };
      return {
        ok: false as const,
        code: typeof candidate.code === 'number' ? candidate.code : undefined,
        message: String(candidate.message ?? error),
        data: candidate.data
      };
    }
  };
  return {
    agentConnection,
    request,
    initialize: () =>
      request(methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'acp-admission-test-client', version: '0.0.0' }
      }),
    close: async () => {
      // The SDK client connection has no close(); closing the agent side
      // ends the stream pair (markClosed also revokes the admission handle).
      await agentConnection.markClosed('test-close');
    }
  };
}

describe('agent role: admission over the SDK loopback (C4)', () => {
  it('resolves the principal from the handle subject — metadata never runs', async () => {
    const authority = new AcpAdmissionAuthority();
    const role = makeRole({ admission: { authority, required: true } });
    const grant = authority.mint({ subject: SUBJECT });
    const loopback = await openAdmittedLoopback(role, grant.handle);
    expect((await loopback.initialize()).ok).toBe(true);
    const session = await loopback.request(methods.agent.session.new, {
      cwd: '/tmp/keeco-acp-test',
      mcpServers: []
    });
    expect(session.ok).toBe(true);
    // The connection's principal is the SUBJECT (metadata authenticate
    // returns null in this harness — only admission could have supplied it).
    expect(loopback.agentConnection.principal).toEqual({
      kind: 'user',
      id: 'user-alice',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1'
    });
    await loopback.close();
    // Connection close revokes the handle: dead for any later connection.
    expect(authority.claim(grant.handle).ok).toBe(false);
  });

  it('REQUIRED mode refuses a handle-less stdio connection (not trusted-local)', async () => {
    const authority = new AcpAdmissionAuthority();
    const role = makeRole({ admission: { authority, required: true } });
    await expect(
      role.openConnection({ transport: 'stdio:process', metadata: {} })
    ).rejects.toMatchObject({
      code: -32000,
      data: { reason: 'admission-required' }
    });
  });

  it('fails closed when a handle is presented but no authority is wired', async () => {
    const role = makeRole({ admission: null });
    await expect(
      role.openConnection({
        transport: 'stdio:process',
        metadata: {},
        admission: { handle: 'anything' }
      })
    ).rejects.toMatchObject({ code: -32014, data: { reason: 'admission-unavailable' } });
  });

  it('rejects unknown handles and handle reuse across connections', async () => {
    const authority = new AcpAdmissionAuthority();
    const role = makeRole({ admission: { authority } });
    await expect(
      role.openConnection({ transport: 'stdio:process', metadata: {}, admission: { handle: 'x' } })
    ).rejects.toMatchObject({ code: -32000, data: { reason: 'unknown-handle' } });

    const grant = authority.mint({ subject: SUBJECT });
    const first = await openAdmittedLoopback(role, grant.handle);
    expect((await first.initialize()).ok).toBe(true);
    // The SAME handle on a second connection: the single claim is consumed.
    await expect(
      role.openConnection({
        transport: 'stdio:process',
        metadata: {},
        admission: { handle: grant.handle }
      })
    ).rejects.toMatchObject({ code: -32000, data: { reason: 'already-claimed' } });
    await first.close();
  });

  it('re-validates expiry on EVERY session operation (mid-connection expiry)', async () => {
    let clock = 1_000_000;
    const authority = new AcpAdmissionAuthority({ now: () => new Date(clock) });
    const role = makeRole({ admission: { authority } });
    const grant = authority.mint({ subject: SUBJECT, ttlMs: 60_000 });
    const loopback = await openAdmittedLoopback(role, grant.handle);
    expect((await loopback.initialize()).ok).toBe(true);
    const session = (await loopback.request(methods.agent.session.new, {
      cwd: '/tmp/keeco-acp-test',
      mcpServers: []
    })) as { ok: boolean; result: { sessionId?: string } };
    expect(session.ok).toBe(true);
    const sessionId = session.result.sessionId ?? '';
    // Before expiry: the prompt runs.
    const fresh = await loopback.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'before-expiry' }]
    });
    expect(fresh.ok).toBe(true);
    // Expiry takes effect on the VERY NEXT operation — no grace period.
    clock += 60_001;
    const stale = await loopback.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'after-expiry' }]
    });
    expect(stale).toMatchObject({ ok: false, code: -32000 });
    expect((rpcDataOf(stale) as { reason?: string } | undefined)?.reason).toBe('expired');
    // And session/resume is equally gated (not just prompts) — the session
    // is real, so the refusal can only come from admission revalidation.
    const resume = await loopback.request(methods.agent.session.resume, {
      sessionId,
      cwd: '/tmp/keeco-acp-test'
    });
    expect(resume).toMatchObject({ ok: false, code: -32000 });
    expect((rpcDataOf(resume) as { reason?: string } | undefined)?.reason).toBe('expired');
    await loopback.close();
  });

  it('host-side revocation cuts the connection off on the next operation', async () => {
    const authority = new AcpAdmissionAuthority();
    const role = makeRole({ admission: { authority } });
    const grant = authority.mint({ subject: SUBJECT });
    const loopback = await openAdmittedLoopback(role, grant.handle);
    expect((await loopback.initialize()).ok).toBe(true);
    authority.revoke(grant.handle);
    const session = await loopback.request(methods.agent.session.new, {
      cwd: '/tmp/keeco-acp-test',
      mcpServers: []
    });
    expect(session).toMatchObject({ ok: false, code: -32000 });
    expect((rpcDataOf(session) as { reason?: string } | undefined)?.reason).toBe('unknown-handle');
    await loopback.close();
  });

  it('observes admission-refused for every refusal path', async () => {
    const events: unknown[] = [];
    const authority = new AcpAdmissionAuthority();
    const role = makeRole({
      admission: { authority, required: true },
      observe: { observe: (event) => events.push(event) }
    });
    await expect(
      role.openConnection({ transport: 'stdio:process', metadata: {} })
    ).rejects.toMatchObject({ code: -32000 });
    expect(events).toContainEqual({ kind: 'admission-refused', reason: 'admission-required' });
  });
});
