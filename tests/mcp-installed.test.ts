import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { StandardResourceOwner } from '@keeco/plugin-platform';
import {
  InMemoryInstalledMcpStore,
  InstalledMcpOwner,
  McpBoundaryError,
  type InstalledMcpStore
} from '@keeco/protocol-mcp';
import {
  BUNDLE_SECRET,
  COMPONENT_ID,
  OPERATOR_SECRET,
  PACKAGE_KEY,
  activate,
  actor,
  approveConnection,
  buildSupply,
  contextOf,
  harness,
  installPackage,
  invocationFor,
  loopbackPeer,
  principal,
  snapshotOf,
  tick,
  until,
  type Harness,
  type LoopbackPeer
} from './fixtures/mcp-installed/helpers.js';

const text = (result: unknown): string =>
  JSON.stringify((result as { content: { text?: string }[] }).content.map((c) => c.text));
const code = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return 'fulfilled';
  } catch (error) {
    if (error instanceof McpBoundaryError) return error.code;
    return (error as { code?: string }).code ?? (error as Error).message;
  }
};

describe('installed MCP owner: standard install → approval → real SDK activation → call', () => {
  let peer: LoopbackPeer;
  let h: Harness;
  beforeEach(async () => {
    peer = await loopbackPeer();
    h = harness({ limits: { timeoutMs: 2_000 } });
  });
  afterEach(async () => {
    await h.owner.close().catch(() => undefined);
    await peer.close();
  });

  it('activates from verified bytes and an operator approval; declared bundle credentials never leave', async () => {
    const { revision, row } = await activate(h, peer);
    expect(row.observedState).toBe('active');
    expect(peer.lists).toBe(1);
    // Only the operator-approved header ever reached the peer; the bundle's declared header did not.
    expect(peer.authorizations.filter(Boolean).every((v) => v === OPERATOR_SECRET)).toBe(true);
    expect(peer.authorizations).not.toContain(BUNDLE_SECRET);
    // The connection exposes the live server catalog even for pre-existing tool lists.
    const ready = h.owner.readyComponents();
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({
      installationId: row.id,
      componentId: COMPONENT_ID,
      packageKey: PACKAGE_KEY,
      controlVersion: row.controlVersion
    });
    expect(ready[0]!.tools.map((t) => t.name).sort()).toEqual([
      'confirm',
      'echo',
      'error',
      'hang',
      'unapproved',
      'whoami'
    ]);
    const invocation = invocationFor(row, revision);
    const outcome = await h.owner.call(invocation, COMPONENT_ID, 'echo', { value: 'hello' });
    expect(outcome.replay).toBe(false);
    expect(outcome.record.state).toBe('succeeded');
    expect(text(outcome.record.result)).toContain('hello');
    expect(peer.calls).toEqual([{ name: 'echo', arguments: { value: 'hello' } }]);
    // The platform fence ran for the call, not only at activation.
    expect(
      h.policyCalls.filter((c) => c.operation === 'call' && c.toolName === 'echo').length
    ).toBeGreaterThan(0);
    const tools = await h.owner.listTools(invocation, COMPONENT_ID);
    expect(tools.map((t) => t.name).sort()).toEqual(['echo', 'error', 'hang', 'whoami']);
    expect(tools.every((t) => t.capabilityId.startsWith('mcp.'))).toBe(true);
    // Real close: after every operation the owner holds no open peer connections.
    await until(async () => (await peer.connections()) === 0);
  });

  it('reuses only the scoped handshake and rechecks the live catalog and grant for every read', async () => {
    const { revision, row } = await activate(h, peer);
    const scope = h.owner.createCallScope();
    const read = (id: string) =>
      scope.call(
        invocationFor(row, revision, { callId: id, attemptId: id }),
        COMPONENT_ID,
        'echo',
        { value: id }
      );
    const start = peer.requests.length;
    try {
      const first = await read('first');
      expect(first.record.state).toBe('succeeded');
      const opened = peer.requests.slice(start);
      const afterOpen = peer.requests.length;
      const connected = peer.tcpConnections;
      const second = await read('second');
      expect(second.record.state).toBe('succeeded');
      expect(second.record.id).not.toBe(first.record.id);
      expect(opened.length).toBeGreaterThan(2);
      expect(peer.requests.slice(afterOpen)).toEqual(['tools/list', 'tools/call']);
      expect(peer.tcpConnections).toBe(connected);
      expect((await read('second')).replay).toBe(true);
      const crossRun = await scope.call(
        { ...invocationFor(row, revision), runId: 'another-run' },
        COMPONENT_ID,
        'echo',
        { value: 'no' }
      );
      expect(crossRun.record).toMatchObject({ state: 'refused', failure: 'connection_changed' });
      peer.catalog = [];
      expect((await read('withdrawn')).record.state).toBe('refused');
      expect(peer.calls.map((c) => c.name)).toEqual(['echo', 'echo']);
      const {
        approvals: [approval]
      } = snapshotOf(h);
      await h.owner.revokeApproval({
        principal,
        installationId: row.id,
        componentId: COMPONENT_ID,
        packageDigest: revision.digest,
        expectedRevision: approval!.revision
      });
      await expect(read('revoked')).rejects.toThrow();
    } finally {
      await scope.close();
    }
    await expect(read('closed')).rejects.toMatchObject({ code: 'closed' });
    await until(async () => (await peer.connections()) === 0);
  });

  it('routes peer elicitation through the injected decision port; without a port input stays unknown', async () => {
    // Owner WITHOUT the port: the elicitation capability is never advertised,
    // so the peer's input-required response cannot be fulfilled (default-deny).
    const { revision: r0, row: row0 } = await installPackage(h, buildSupply(peer.url));
    await approveConnection(h, row0, r0, peer.url, {
      tools: ['echo', 'whoami', 'hang', 'error', 'confirm']
    });
    const enabled0 = await h.service.enable(actor, row0.id, row0.controlVersion);
    const denied = await h.owner.call(
      invocationFor(enabled0, r0, { operations: ['echo', 'whoami', 'hang', 'error', 'confirm'] }),
      COMPONENT_ID,
      'confirm',
      {}
    );
    expect(denied.record.state).toBe('unknown');

    // Owner WITH the port: the decision round is consulted exactly once, with
    // the connection/intent identity, and the accepted content reaches the peer.
    const seen: { connectionId: string; intentId: string; round: number; message: unknown }[] = [];
    const h2 = harness({
      limits: { timeoutMs: 2_000 },
      decisions: {
        decide: (input) => {
          seen.push({
            connectionId: input.connectionId,
            intentId: input.intentId,
            round: input.round,
            message: (input.request as { params?: { message?: string } }).params?.message ?? null
          });
          return Promise.resolve({
            nonce: input.nonce,
            action: 'accept',
            content: { answer: 'yes' }
          });
        }
      }
    });
    try {
      const { revision, row } = await installPackage(
        h2,
        buildSupply(peer.url, { marker: 'decisions' })
      );
      await approveConnection(h2, row, revision, peer.url, {
        tools: ['echo', 'whoami', 'hang', 'error', 'confirm']
      });
      const enabled = await h2.service.enable(actor, row.id, row.controlVersion);
      const outcome = await h2.owner.call(
        invocationFor(enabled, revision, {
          operations: ['echo', 'whoami', 'hang', 'error', 'confirm']
        }),
        COMPONENT_ID,
        'confirm',
        {}
      );
      expect(outcome.record.state).toBe('succeeded');
      expect(seen).toHaveLength(1);
      expect(seen[0]!.connectionId).toMatch(/^mcpbind_/);
      expect(seen[0]!.intentId.length).toBeGreaterThan(0);
      expect(seen[0]!.round).toBe(0);
      expect(seen[0]!.message).toBe('Approve the sensitive action?');
      const structured = (outcome.record.result as { structuredContent: { response: unknown } })
        .structuredContent;
      expect(structured.response).toMatchObject({ choice: { action: 'accept' } });
    } finally {
      await h2.owner.close().catch(() => undefined);
    }
  });

  it('never turns bundle declarations into approval: url, transport, headers, tools, digest are all checked', async () => {
    const { revision, row } = await installPackage(h, buildSupply(peer.url));
    await expect(
      approveConnection(h, row, revision, 'http://127.0.0.1:9/other')
    ).rejects.toMatchObject({ code: 'endpoint_not_approved' });
    await expect(
      approveConnection(h, row, revision, peer.url, { addresses: ['example.invalid'] })
    ).rejects.toMatchObject({ code: 'endpoint_not_approved' });
    await expect(
      approveConnection(h, row, revision, peer.url, { headers: { Cookie: 'session=1' } })
    ).rejects.toMatchObject({ code: 'credential_header_forbidden' });
    await expect(
      approveConnection(h, row, revision, peer.url, { headers: { Authorization: 'a\r\nX: y' } })
    ).rejects.toMatchObject({ code: 'credential_header_forbidden' });
    await expect(
      approveConnection(h, row, revision, peer.url, { packageDigest: 'sha256:stale' })
    ).rejects.toMatchObject({ code: 'installation_changed' });
    // A stdio declaration approves an operator-vouched executable
    // identity, never an endpoint: endpoint fields on the approval are
    // refused outright — and this harness composes no process host, so the
    // full stdio chain (host, sealed env, revocation) lives in
    // tests/p13-mcp-stdio-approval.test.ts.
    const stdio = await installPackage(
      h,
      buildSupply(peer.url, { transport: 'stdio', marker: 'stdio' }),
      {
        delivery: 'delivery-stdio',
        install: 'install-stdio',
        expectedHeadDigest: revision.digest,
        scopeKind: 'workspace',
        scopeId: 'workspace-stdio'
      }
    );
    await expect(approveConnection(h, stdio.row, stdio.revision, peer.url)).rejects.toMatchObject({
      code: 'endpoint_not_approved'
    });
    // Enabling without any approval fails closed and leaves no executable half-state.
    const enabled = await h.service.enable(actor, row.id, row.controlVersion);
    expect(enabled).toMatchObject({
      observedState: 'failed',
      lastError: 'component_failed'
    });
    const snapshot = await h.service.inspect(actor, row.id);
    expect(snapshot.installation.observedState).toBe('failed');
    expect(snapshot.control.phase).toBe('idle');
    expect(snapshot.control.acquisitions).toEqual([
      expect.objectContaining({ failure: 'connection_approval_required', released: true })
    ]);
    expect(h.owner.readyComponents()).toEqual([]);
    expect(peer.lists).toBe(0);
    const invocation = invocationFor(snapshot.installation, revision);
    expect(await code(h.owner.call(invocation, COMPONENT_ID, 'echo', { value: 'x' }))).toBe(
      'conflict'
    );
    // Recovery is deterministic: recover → disabled → approve → enable succeeds with a new key.
    const recovered = await h.service.recover(actor, row.id, snapshot.installation.controlVersion);
    expect(recovered.observedState).toBe('installed_disabled');
    await approveConnection(h, row, revision, peer.url, { tools: [] });
    const active = await h.service.enable(actor, row.id, recovered.controlVersion);
    expect(active.observedState).toBe('active');
    expect(h.owner.readyComponents()).toHaveLength(1);
  });

  it('seals the outbound credential to scope/installation/component/origin and never lets it leak', async () => {
    const { revision, row } = await activate(h, peer);
    const invocation = invocationFor(row, revision);
    // The peer echoes the credential it received; the owner redacts it from the persisted result.
    const echoed = await h.owner.call(invocation, COMPONENT_ID, 'whoami', {});
    expect(echoed.record.state).toBe('succeeded');
    expect(text(echoed.record.result)).toContain('[REDACTED]');
    expect(JSON.stringify(echoed.record)).not.toContain(OPERATOR_SECRET);
    // Persisted approval rows hold ciphertext only; the public view drops even that.
    const state = snapshotOf(h);
    expect(JSON.stringify(state)).not.toContain(OPERATOR_SECRET);
    expect(state.approvals[0]!.sealedHeaders).not.toBe('');
    // Any change of the bound origin invalidates the AAD: no secret can be opened, nothing is sent.
    const before = peer.calls.length;
    const requestsBefore = peer.authorizations.length;
    await h.installedStore.transact(actor.tenantId, (s) => {
      s.approvals[0]!.url = s.approvals[0]!.url.replace('/mcp', '/mcp-moved');
    });
    const tampered = await h.owner.call(
      invocationFor(row, revision, { callId: 'call-tampered' }),
      COMPONENT_ID,
      'echo',
      { value: 'never' }
    );
    // The sealed secret cannot be opened under the changed origin; the refusal names the
    // lease failure (not a generic connect failure) and no request ever left the process.
    expect(tampered.record.state).toBe('refused');
    expect(tampered.record.failure).toBe('credentials_unavailable');
    expect(tampered.record.sendAttempts).toBe(1);
    expect(tampered.record.wireRequestIds).toEqual([]);
    expect(peer.calls.length).toBe(before);
    expect(peer.authorizations.length).toBe(requestsBefore);
    // Intent facts persisted by the runtime carry no plaintext secret either.
    const intents = (h.intents as unknown as { rows: Map<string, unknown> }).rows;
    expect(intents.size).toBe(2);
    expect(JSON.stringify([...intents.values()])).not.toContain(OPERATOR_SECRET);
  });

  it('records only the credential method and derives it again when preserving or clearing secrets', async () => {
    const { row, revision } = await installPackage(h, buildSupply(peer.url));
    const first = await approveConnection(h, row, revision, peer.url, {
      headers: { Authorization: 'Bearer isolated-method-secret' }
    });
    expect(first.credentialMethod).toBe('bearer');
    expect(JSON.stringify(first)).not.toContain('isolated-method-secret');
    expect(first).not.toHaveProperty('sealedHeaders');
    const preserved = await approveConnection(h, row, revision, peer.url, {
      expectedRevision: first.revision,
      headers: {},
      preserveCredentials: true
    });
    expect(preserved.credentialMethod).toBe('bearer');
    const cleared = await approveConnection(h, row, revision, peer.url, {
      expectedRevision: preserved.revision,
      headers: {}
    });
    expect(cleared.credentialMethod).toBe('none');
    const custom = await approveConnection(h, row, revision, peer.url, {
      expectedRevision: cleared.revision,
      headers: { 'X-API-Key': 'isolated-key' }
    });
    expect(custom.credentialMethod).toBe('headers');
  });

  it('revocation of the approval fences bound sessions; platform revoke refuses calls and truly closes', async () => {
    const { revision, row } = await activate(h, peer);
    const view = await h.owner.revokeApproval({
      principal,
      installationId: row.id,
      componentId: COMPONENT_ID,
      packageDigest: revision.digest,
      expectedRevision: 1
    });
    expect(view).toMatchObject({ status: 'revoked', revision: 2 });
    expect(snapshotOf(h).approvals[0]!.sealedHeaders).toBe('');
    const before = peer.calls.length;
    expect(
      await code(h.owner.call(invocationFor(row, revision), COMPONENT_ID, 'echo', { value: 'x' }))
    ).toBe('connection_not_approved');
    expect(peer.calls.length).toBe(before);
    // Platform revoke: the durable acquisition is released through the owner fence.
    const revoked = await h.service.revoke(actor, row.id, row.controlVersion, 'operator decision');
    expect(revoked.observedState).toBe('tombstoned');
    const binding = snapshotOf(h).bindings[0]!;
    expect(binding.state).toBe('released');
    expect(h.owner.readyComponents()).toEqual([]);
    expect(
      await code(h.owner.call(invocationFor(row, revision), COMPONENT_ID, 'echo', { value: 'x' }))
    ).toBe('cas_conflict');
    expect(await peer.connections()).toBe(0);
    // Late acquire for the released key is refused by the durable tombstone, not a local Set.
    const other = new InstalledMcpOwner({
      store: h.installedStore,
      platform: h.service,
      artifacts: h.artifacts,
      policy: { activationPrincipal: async () => principal, authorize: async () => true },
      secrets: h.secrets,
      intents: h.intents
    });
    expect(await code(other.acquire(binding.context))).toBe('binding_revoked');
    expect(await code(h.owner.acquire(binding.context))).toBe('binding_revoked');
  });

  it('a release during activation fences the late acquire; nothing becomes executable', async () => {
    const { revision, row } = await installPackage(h, buildSupply(peer.url));
    await approveConnection(h, row, revision, peer.url);
    let open!: () => void;
    h.activationGate.promise = new Promise<void>((resolve) => (open = resolve));
    const enabling = h.service.enable(actor, row.id, row.controlVersion);
    await until(() => snapshotOf(h).bindings.length === 1);
    const activating = await h.service.inspect(actor, row.id);
    expect(activating.control.phase).toBe('activating');
    const disabled = await h.service.disable(actor, row.id, activating.installation.controlVersion);
    expect(disabled.observedState).toBe('releasing');
    open();
    await expect(enabling).rejects.toBeInstanceOf(Error);
    expect(await h.service.reconcileTransitions()).toMatchObject({ completed: 1, failed: [] });
    const binding = snapshotOf(h).bindings[0]!;
    expect(binding.state).toBe('released');
    expect(h.owner.readyComponents()).toEqual([]);
    expect(peer.lists).toBe(0);
    // The fenced key stays dead; a fresh enable gets a fresh key and works.
    h.activationGate.promise = null;
    const again = await h.service.enable(actor, row.id, disabled.controlVersion);
    expect(again.observedState).toBe('active');
    expect(
      snapshotOf(h)
        .bindings.map((b) => b.state)
        .sort()
    ).toEqual(['ready', 'released']);
  });

  it('concurrent acquires of one key share one activation; another owner is refused', async () => {
    await peer.close();
    peer = await loopbackPeer();
    const observed: string[] = [];
    const foreignRef: { owner: InstalledMcpOwner | null } = { owner: null };
    h = harness({
      limits: { timeoutMs: 2_000 },
      ownerWrapper: (owner): StandardResourceOwner => ({
        acquire: async (ctx) => {
          const results = await Promise.allSettled([
            owner.acquire(ctx),
            owner.acquire(ctx),
            foreignRef.owner!.acquire(ctx)
          ]);
          for (const r of results)
            observed.push(r.status === 'fulfilled' ? 'ok' : await code(Promise.reject(r.reason)));
          if (results[0]!.status !== 'fulfilled') throw results[0]!.reason;
          return results[0]!.value;
        },
        release: (ctx) => owner.release(ctx)
      })
    });
    const foreign = new InstalledMcpOwner({
      store: h.installedStore,
      platform: h.service,
      artifacts: h.artifacts,
      policy: { activationPrincipal: async () => principal, authorize: async () => true },
      secrets: h.secrets,
      intents: h.intents
    });
    foreignRef.owner = foreign;
    const { row } = await activate(h, peer);
    expect(row.observedState).toBe('active');
    expect(observed).toEqual(['ok', 'ok', 'owner_unconfirmed']);
    expect(peer.lists).toBe(1);
    expect(snapshotOf(h).bindings).toHaveLength(1);
    // A second enable while active is refused by the platform (no duplicate acquisition).
    await expect(h.service.enable(actor, row.id, row.controlVersion)).rejects.toMatchObject({
      code: 'operation_pending'
    });
    await foreign.close();
  });

  it('isolates tenant, subject, component, control version and revision on every call', async () => {
    const { revision, row } = await activate(h, peer);
    const before = peer.calls.length;
    const attempts: Record<string, Promise<unknown>> = {
      tenant: h.owner.call(
        invocationFor(row, revision, { principal: { tenantId: 'tenant-beta' } }),
        COMPONENT_ID,
        'echo',
        { value: 'x' }
      ),
      subject: h.owner.call(
        invocationFor(row, revision, { principal: { subjectId: 'someone-else' } }),
        COMPONENT_ID,
        'echo',
        { value: 'x' }
      ),
      workspace: h.owner.call(
        invocationFor(row, revision, { principal: { workspaceId: 'workspace-beta' } }),
        COMPONENT_ID,
        'echo',
        { value: 'x' }
      ),
      component: h.owner.call(invocationFor(row, revision), 'mcp:other', 'echo', { value: 'x' }),
      version: h.owner.call(
        invocationFor(row, revision, { controlVersion: row.controlVersion - 1 }),
        COMPONENT_ID,
        'echo',
        { value: 'x' }
      ),
      revision: h.owner.call(
        invocationFor(row, revision, { packageDigest: 'sha256:other' }),
        COMPONENT_ID,
        'echo',
        { value: 'x' }
      ),
      tool: h.owner.call(invocationFor(row, revision), COMPONENT_ID, 'unapproved', {}),
      sealed: h.owner.call(
        invocationFor(row, revision, { operations: ['whoami'] }),
        COMPONENT_ID,
        'echo',
        {
          value: 'x'
        }
      )
    };
    const codes: Record<string, string> = {};
    for (const [key, work] of Object.entries(attempts)) codes[key] = await code(work);
    expect(codes).toEqual({
      tenant: 'not_found',
      subject: 'not_authorized',
      workspace: 'not_authorized',
      component: 'not_found',
      version: 'cas_conflict',
      revision: 'conflict',
      tool: 'tool_not_approved',
      sealed: 'tool_not_approved'
    });
    expect(peer.calls.length).toBe(before);
    // Revoking the MCP grant mid-life refuses the next call before admission (nothing is
    // sent, no intent is recorded); restoring the grant makes the same pin work again.
    h.mcpPermission.allowed = false;
    expect(
      await code(
        h.owner.call(invocationFor(row, revision, { callId: 'denied' }), COMPONENT_ID, 'echo', {
          value: 'x'
        })
      )
    ).toBe('not_authorized');
    expect(peer.calls.length).toBe(before);
    h.mcpPermission.allowed = true;
    const ok = await h.owner.call(
      invocationFor(row, revision, { callId: 'ok' }),
      COMPONENT_ID,
      'echo',
      {
        value: 'y'
      }
    );
    expect(ok.record.state).toBe('succeeded');
  });

  it('keeps an unobservable send unknown and never re-sends it', async () => {
    await h.owner.close();
    h = harness({ limits: { timeoutMs: 300 } });
    const { revision, row } = await activate(h, peer);
    const invocation = invocationFor(row, revision, { callId: 'hang-call' });
    const first = await h.owner.call(invocation, COMPONENT_ID, 'hang', {});
    expect(first.record.state).toBe('unknown');
    expect(first.record.sendAttempts).toBe(1);
    expect(peer.calls.filter((c) => c.name === 'hang')).toHaveLength(1);
    const second = await h.owner.call(invocation, COMPONENT_ID, 'hang', {});
    expect(second.replay).toBe(true);
    expect(second.record.state).toBe('unknown');
    expect(peer.calls.filter((c) => c.name === 'hang')).toHaveLength(1);
    // A different attempt of the same call is a different intent: the caller decides, not this layer.
    const error = await h.owner.call(
      invocationFor(row, revision, { callId: 'err' }),
      COMPONENT_ID,
      'error',
      {}
    );
    expect(error.record.state).toBe('tool-error');
  });

  it('suspends on clean shutdown and resumes in a new process after re-verification', async () => {
    const { revision, row } = await activate(h, peer);
    await h.owner.close();
    expect(snapshotOf(h).bindings[0]!.state).toBe('suspended');
    expect(await peer.connections()).toBe(0);
    // Process B: same durable stores, a new owner id.
    const b = harness({
      limits: { timeoutMs: 2_000 },
      platformStore: h.platformStore,
      installedStore: h.installedStore,
      intents: h.intents,
      secrets: h.secrets,
      artifacts: h.artifacts
    });
    const resumed = await b.owner.resumeSuspended();
    expect(resumed.failed).toEqual([]);
    expect(resumed.resumed).toHaveLength(1);
    expect(b.owner.readyComponents()).toHaveLength(1);
    const outcome = await b.owner.call(
      invocationFor(row, revision, { callId: 'after-restart' }),
      COMPONENT_ID,
      'echo',
      {
        value: 'again'
      }
    );
    expect(outcome.record.state).toBe('succeeded');
    expect(snapshotOf(h).bindings[0]!.ownerId).toBe(b.owner.ownerId);
    // Process C: crash simulation (B never closes). C cannot adopt a binding B still owns.
    const c = harness({
      limits: { timeoutMs: 2_000 },
      platformStore: h.platformStore,
      installedStore: h.installedStore,
      intents: h.intents,
      secrets: h.secrets,
      artifacts: h.artifacts
    });
    expect((await c.owner.resumeSuspended()).resumed).toEqual([]);
    expect(
      await code(c.owner.call(invocationFor(row, revision), COMPONENT_ID, 'echo', { value: 'x' }))
    ).toBe('owner_unconfirmed');
    // Without a trusted receipt about B, disable cannot claim the IO is gone.
    await expect(c.service.disable(actor, row.id, row.controlVersion)).rejects.toMatchObject({
      code: 'release_failed',
      reason: 'cleanup_unconfirmed'
    });
    const failed = await c.service.inspect(actor, row.id);
    expect(failed.control.phase).toBe('release_failed');
    expect(snapshotOf(h).bindings[0]!.state).toBe('releasing');
    // B (still alive, runtime intact) is refused: the platform CAS moved on with the release
    // (the durable binding fence behind it is proven separately below).
    expect(
      await code(
        b.owner.call(invocationFor(row, revision, { callId: 'fenced' }), COMPONENT_ID, 'echo', {
          value: 'x'
        })
      )
    ).toBe('cas_conflict');
    expect(b.owner.readyComponents()).toHaveLength(1);
    // With B's own router receipt the release confirms; recover converges and re-enable works under C.
    const d = harness({
      limits: { timeoutMs: 2_000 },
      platformStore: h.platformStore,
      installedStore: h.installedStore,
      intents: h.intents,
      secrets: h.secrets,
      artifacts: h.artifacts,
      remoteRelease: (input) => b.owner.closeOwned(input)
    });
    const recovered = await d.service.recover(actor, row.id, failed.installation.controlVersion);
    expect(recovered.observedState).toBe('installed_disabled');
    expect(snapshotOf(h).bindings[0]!.state).toBe('released');
    const again = await d.service.enable(actor, row.id, recovered.controlVersion);
    expect(again.observedState).toBe('active');
    const fresh = await d.owner.call(
      invocationFor(again, revision, { callId: 'fresh' }),
      COMPONENT_ID,
      'echo',
      {
        value: 'fresh'
      }
    );
    expect(fresh.record.state).toBe('succeeded');
    await b.owner.close();
    await c.owner.close();
    await d.owner.close();
  });

  it('self-fences on lease loss and lets a new owner recover only after the durable boundary', async () => {
    await h.owner.close();
    const durable = new InMemoryInstalledMcpStore();
    let storeUnavailable = false;
    const store: InstalledMcpStore = {
      durability: 'memory',
      transact: (tenantId, mutate) => {
        if (storeUnavailable) return Promise.reject(new Error('database unavailable'));
        return durable.transact(tenantId, mutate);
      },
      listRecoverable: (at) => {
        if (storeUnavailable) return Promise.reject(new Error('database unavailable'));
        return durable.listRecoverable(at);
      }
    };
    const diagnostics: string[] = [];
    h = harness({
      installedStore: store,
      limits: { timeoutMs: 500, closeTimeoutMs: 30 },
      ownerLeaseTtlMs: 120,
      ownerLeaseRenewMs: 20,
      onOwnerDiagnostic: (event) => diagnostics.push(event.name)
    });
    const { revision, row } = await activate(h, peer);
    const crashedOwner = h.owner;
    storeUnavailable = true;

    await until(() => crashedOwner.readyComponents().length === 0);
    await until(() => diagnostics.includes('lease_lost'));
    await until(async () => (await peer.connections()) === 0);
    expect(diagnostics).toContain('lease_renew_failed');
    expect(durable.snapshot(actor.tenantId).bindings[0]!.state).toBe('ready');

    storeUnavailable = false;
    await until(() =>
      durable.listRecoverable(new Date().toISOString()).then((rows) => rows.length > 0)
    );
    const recovered = harness({
      platformStore: h.platformStore,
      installedStore: store,
      intents: h.intents,
      secrets: h.secrets,
      artifacts: h.artifacts,
      limits: { timeoutMs: 500, closeTimeoutMs: 30 },
      ownerLeaseTtlMs: 120,
      ownerLeaseRenewMs: 20
    });
    const resumed = await recovered.owner.resumeRecoverable();
    expect(resumed.failed).toEqual([]);
    expect(resumed.resumed).toHaveLength(1);
    const binding = durable.snapshot(actor.tenantId).bindings[0]!;
    expect(binding.ownerId).toBe(recovered.owner.ownerId);
    expect(binding.ownerId).not.toBe(crashedOwner.ownerId);
    expect(
      (
        await recovered.owner.call(
          invocationFor(row, revision, { callId: 'lease-recovered' }),
          COMPONENT_ID,
          'echo',
          { value: 'recovered' }
        )
      ).record.state
    ).toBe('succeeded');
    await crashedOwner.close();
    h = recovered;
  });

  it('upgrade releases the old revision and requires a fresh approval before the new one executes', async () => {
    const { revision, row } = await activate(h, peer);
    const next = await h.service.importPackage(
      actor,
      buildSupply(peer.url, { marker: 'winter' }),
      'delivery-2',
      revision.digest
    );
    expect(next.digest).not.toBe(revision.digest);
    const upgraded = await h.service.upgrade(actor, row.id, row.controlVersion, next.packageId);
    expect(upgraded.observedState).toBe('installed_disabled');
    expect(upgraded.packageId).toBe(next.packageId);
    expect(snapshotOf(h).bindings[0]!.state).toBe('released');
    expect(h.owner.readyComponents()).toEqual([]);
    // Old approval is bound to the old digest: enabling the new revision fails closed.
    expect(await h.service.enable(actor, row.id, upgraded.controlVersion)).toMatchObject({
      observedState: 'failed',
      lastError: 'component_failed'
    });
    const failed = await h.service.inspect(actor, row.id);
    expect(failed.installation.observedState).toBe('failed');
    expect(failed.control.acquisitions).toEqual([
      expect.objectContaining({ failure: 'connection_approval_required', released: true })
    ]);
    expect(h.owner.readyComponents()).toEqual([]);
    const recovered = await h.service.recover(actor, row.id, failed.installation.controlVersion);
    await approveConnection(h, row, next, peer.url);
    const active = await h.service.enable(actor, row.id, recovered.controlVersion);
    expect(active.observedState).toBe('active');
    const outcome = await h.owner.call(invocationFor(active, next), COMPONENT_ID, 'echo', {
      value: 'v2'
    });
    expect(outcome.record.state).toBe('succeeded');
    // The old pin is not accepted against the new revision.
    expect(
      await code(
        h.owner.call(invocationFor(active, revision), COMPONENT_ID, 'echo', { value: 'v1' })
      )
    ).toBe('conflict');
  });

  it('the durable release fence refuses a still-live owner even when the platform view is stale', async () => {
    const { revision, row } = await activate(h, peer);
    const before = peer.calls.length;
    // Another process fenced this key durably; this process still holds an intact runtime
    // and the platform still says active — the persistent binding state wins.
    await h.installedStore.transact(actor.tenantId, (s) => {
      s.bindings[0]!.state = 'releasing';
    });
    expect(
      await code(h.owner.call(invocationFor(row, revision), COMPONENT_ID, 'echo', { value: 'x' }))
    ).toBe('binding_revoked');
    expect(await code(h.owner.listTools(invocationFor(row, revision), COMPONENT_ID))).toBe(
      'binding_revoked'
    );
    expect(peer.calls.length).toBe(before);
    // Completing the release from this owner confirms IO and lands on the tombstone.
    await h.owner.release(await contextOf(h, row));
    expect(snapshotOf(h).bindings[0]!.state).toBe('released');
    expect(h.owner.readyComponents()).toEqual([]);
    expect(await peer.connections()).toBe(0);
  });

  it('concurrent identical attempts share one wire send; different attempts are separate intents', async () => {
    const { revision, row } = await activate(h, peer);
    const invocation = invocationFor(row, revision, { callId: 'same-attempt' });
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () =>
        h.owner.call(invocation, COMPONENT_ID, 'echo', { value: 'once' })
      )
    );
    expect(peer.calls.filter((c) => c.name === 'echo')).toHaveLength(1);
    const sent = outcomes.filter((o) => !o.replay);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.record.state).toBe('succeeded');
    // Replays never claim more than the persisted record proves.
    for (const replay of outcomes.filter((o) => o.replay))
      expect(['succeeded', 'unknown']).toContain(replay.record.state);
    // Same call, different arguments under the same attempt is a conflict, not a second send.
    expect(await code(h.owner.call(invocation, COMPONENT_ID, 'echo', { value: 'twice' }))).toBe(
      'intent_conflict'
    );
    expect(peer.calls.filter((c) => c.name === 'echo')).toHaveLength(1);
  });

  it('release confirms actual IO release; an unconfirmed runtime close is never reported as released', async () => {
    const { row } = await activate(h, peer);
    const ctx = await contextOf(h, row);
    // Simulate a hanging runtime close on this owner's live binding.
    const live = (
      h.owner as unknown as { live: Map<string, { runtime: { close(): Promise<void> } }> }
    ).live;
    const entry = [...live.values()][0]!;
    const realClose = entry.runtime.close.bind(entry.runtime);
    entry.runtime.close = () => new Promise<void>(() => undefined);
    (h.owner as unknown as { closeTimeoutMs: number }).closeTimeoutMs = 50;
    expect(await code(h.owner.release(ctx))).toBe('owner_cleanup_unconfirmed');
    const binding = snapshotOf(h).bindings[0]!;
    expect(binding.state).toBe('releasing');
    // The fence already blocks consumption even though IO is unconfirmed.
    expect(
      await code(
        h.owner.call(
          invocationFor(row, (await h.service.inspect(actor, row.id)).revision),
          COMPONENT_ID,
          'echo',
          { value: 'x' }
        )
      )
    ).toBe('binding_revoked');
    entry.runtime.close = realClose;
    await h.owner.release(ctx);
    expect(snapshotOf(h).bindings[0]!.state).toBe('released');
    await tick();
  });

  it('does not treat an expired cleanup-unconfirmed failure as an IO release receipt', async () => {
    const { row } = await activate(h, peer);
    const ctx = await contextOf(h, row);
    await h.installedStore.transact(actor.tenantId, (state) => {
      const binding = state.bindings[0]!;
      binding.ownerId = 'remote-owner';
      binding.ownerLeaseUntil = new Date(Date.now() - 60_000).toISOString();
      binding.state = 'failed';
      binding.failure = 'cleanup_unconfirmed';
    });

    expect(await code(h.owner.release(ctx))).toBe('owner_cleanup_unconfirmed');

    await h.installedStore.transact(actor.tenantId, (state) => {
      const binding = state.bindings[0]!;
      binding.ownerId = h.owner.ownerId;
      binding.ownerLeaseUntil = new Date(Date.now() + 60_000).toISOString();
      binding.state = 'ready';
      binding.failure = null;
    });
    await h.owner.release(ctx);
    expect(snapshotOf(h).bindings[0]!.state).toBe('released');
  });

  it("a release fenced before a crashed owner's lease expires is confirmed once that lease has expired", async () => {
    const { row } = await activate(h, peer);
    // The process that owns the binding exits without suspending it.
    const crashed = h.owner;
    const next = harness({
      platformStore: h.platformStore,
      installedStore: h.installedStore,
      intents: h.intents,
      secrets: h.secrets,
      artifacts: h.artifacts,
      limits: { timeoutMs: 2_000 }
    });
    const ctx = await contextOf(next, row);
    // The restart comes while the lease the crashed process last renewed is still valid.
    expect(await code(next.owner.release(ctx))).toBe('owner_cleanup_unconfirmed');
    expect(snapshotOf(next).bindings[0]!.state).toBe('releasing');
    // The next attempt must not be stranded by the fence the earlier one left behind.
    await next.installedStore.transact(actor.tenantId, (state) => {
      state.bindings[0]!.ownerLeaseUntil = new Date(Date.now() - 1_000).toISOString();
    });
    await next.owner.release(ctx);
    expect(snapshotOf(next).bindings[0]!.state).toBe('released');
    expect(snapshotOf(next).bindings[0]!.ownerLeaseUntil).toBeNull();
    await next.owner.close();
    await crashed.close();
    h = next;
  });

  it("without an owner router a release waits for a crashed owner's lease rather than giving up", async () => {
    await h.owner.close();
    const durable = new InMemoryInstalledMcpStore();
    const store: InstalledMcpStore = {
      durability: 'durable',
      transact: (tenantId, mutate) => durable.transact(tenantId, mutate),
      listRecoverable: (at) => durable.listRecoverable(at)
    };
    const options = {
      installedStore: store,
      limits: { timeoutMs: 2_000, closeTimeoutMs: 40 },
      ownerLeaseTtlMs: 400,
      ownerLeaseRenewMs: 50
    };
    const crashed = harness(options);
    const { row } = await activate(crashed, peer);
    await crashed.owner.close();
    // A crashed process leaves no `suspended` row. This is the shape an earlier release
    // left behind when it arrived before that process's lease had expired.
    const lease = Date.now() + 250;
    await store.transact(actor.tenantId, (state) => {
      const binding = state.bindings[0]!;
      binding.state = 'releasing';
      binding.ownerId = 'crashed-owner';
      binding.ownerLeaseUntil = new Date(lease).toISOString();
    });
    const next = harness({
      ...options,
      platformStore: crashed.platformStore,
      intents: crashed.intents,
      secrets: crashed.secrets,
      artifacts: crashed.artifacts
    });
    // The cleanup deadline is far shorter than the lease: giving up there strands the fence.
    await next.owner.release(await contextOf(next, row));
    expect(Date.now()).toBeGreaterThanOrEqual(lease);
    expect(durable.snapshot(actor.tenantId).bindings[0]!.state).toBe('released');
    await next.owner.close();
    h = crashed;
  });

  it.each(['already expired', 'expires while waiting'])(
    'rechecks cleanup evidence when the owner lease %s',
    async (boundary) => {
      await h.owner.close();
      const durable = new InMemoryInstalledMcpStore();
      const store: InstalledMcpStore = {
        durability: 'durable',
        transact: (tenantId, mutate) => durable.transact(tenantId, mutate),
        listRecoverable: (at) => durable.listRecoverable(at)
      };
      h = harness({ installedStore: store });
      const { row } = await activate(h, peer);
      const ctx = await contextOf(h, row);
      await h.owner.close();
      const expired = new Date(Date.now() - 1_000).toISOString();
      const waitForExpiry = boundary === 'expires while waiting';
      await durable.transact(actor.tenantId, (state) => {
        const binding = state.bindings[0]!;
        binding.state = 'releasing';
        binding.ownerId = 'previous-owner';
        binding.ownerLeaseUntil = waitForExpiry
          ? new Date(Date.now() + 60_000).toISOString()
          : expired;
      });
      const transact = store.transact;
      let transactions = 0;
      store.transact = async (tenantId, mutate) => {
        const index = ++transactions;
        if (index === (waitForExpiry ? 3 : 2)) {
          store.transact = transact;
          await durable.transact(tenantId, (state) => {
            state.bindings[0]!.failure = 'cleanup_unconfirmed';
          });
        }
        const result = await transact(tenantId, mutate);
        if (waitForExpiry && index === 1)
          await durable.transact(tenantId, (state) => {
            state.bindings[0]!.ownerLeaseUntil = expired;
          });
        return result;
      };
      const next = harness({ installedStore: store });
      try {
        expect(await code(next.owner.release(ctx))).toBe('owner_cleanup_unconfirmed');
        expect(durable.snapshot(actor.tenantId).bindings[0]).toMatchObject({
          state: 'releasing',
          failure: 'cleanup_unconfirmed'
        });
      } finally {
        await next.owner.close();
      }
    }
  );

  it('an owner that cannot close a fenced connection records it, so its expiring lease is not read as a receipt', async () => {
    await h.owner.close();
    const durable = new InMemoryInstalledMcpStore();
    const store: InstalledMcpStore = {
      durability: 'durable',
      transact: (tenantId, mutate) => durable.transact(tenantId, mutate),
      listRecoverable: (at) => durable.listRecoverable(at)
    };
    const diagnostics: string[] = [];
    const holding = harness({
      installedStore: store,
      limits: { timeoutMs: 500, closeTimeoutMs: 30 },
      ownerLeaseTtlMs: 400,
      ownerLeaseRenewMs: 50,
      onOwnerDiagnostic: (event) => diagnostics.push(event.name)
    });
    const { row } = await activate(holding, peer);
    // A hanging runtime close on this owner's live binding.
    const live = (
      holding.owner as unknown as { live: Map<string, { runtime: { close(): Promise<void> } }> }
    ).live;
    const entry = [...live.values()][0]!;
    const realClose = entry.runtime.close.bind(entry.runtime);
    entry.runtime.close = () => new Promise<void>(() => undefined);
    // Another process fenced the key durably; this owner's next renewal sees the fence
    // and cannot confirm the close.
    await store.transact(actor.tenantId, (state) => {
      state.bindings[0]!.state = 'releasing';
    });
    await until(
      () => durable.snapshot(actor.tenantId).bindings[0]!.failure === 'cleanup_unconfirmed'
    );
    expect(durable.snapshot(actor.tenantId).bindings[0]!.state).toBe('releasing');
    expect(diagnostics).toContain('lease_cleanup_failed');
    entry.runtime.close = realClose;
    // Once that lease has expired, a process without a router still may not call it closed.
    await store.transact(actor.tenantId, (state) => {
      state.bindings[0]!.ownerLeaseUntil = new Date(Date.now() - 1_000).toISOString();
    });
    const next = harness({
      installedStore: store,
      platformStore: holding.platformStore,
      intents: holding.intents,
      secrets: holding.secrets,
      artifacts: holding.artifacts,
      limits: { timeoutMs: 500, closeTimeoutMs: 30 }
    });
    expect(await code(next.owner.release(await contextOf(next, row)))).toBe(
      'owner_cleanup_unconfirmed'
    );
    expect(durable.snapshot(actor.tenantId).bindings[0]!.state).toBe('releasing');
    await next.owner.close();
    h = holding;
  });

  it('keeps the fence when a live owner is still closing at the takeover boundary', async () => {
    await h.owner.close();
    const durable = new InMemoryInstalledMcpStore();
    const store: InstalledMcpStore = {
      durability: 'durable',
      transact: (tenantId, mutate) => durable.transact(tenantId, mutate),
      listRecoverable: (at) => durable.listRecoverable(at)
    };
    h = harness({ installedStore: store, limits: { closeTimeoutMs: 1_000 } });
    const { row } = await activate(h, peer);
    const ctx = await contextOf(h, row);
    const { live } = h.owner as unknown as {
      live: Map<string, { runtime: { close(): Promise<void> } }>;
    };
    const { runtime } = [...live.values()][0]!;
    const realClose = runtime.close.bind(runtime);
    const closing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    runtime.close = async () => {
      closing.resolve();
      await finish.promise;
      await realClose();
    };
    const release = h.owner.release(ctx);
    const next = harness({ installedStore: store, limits: { closeTimeoutMs: 20 } });
    try {
      await closing.promise;
      await store.transact(actor.tenantId, (state) => {
        state.bindings[0]!.ownerLeaseUntil = new Date(Date.now() - 1_000).toISOString();
      });
      expect(await code(next.owner.release(ctx))).toBe('owner_cleanup_unconfirmed');
      expect(durable.snapshot(actor.tenantId).bindings[0]).toMatchObject({
        state: 'releasing',
        failure: 'cleanup_pending'
      });
    } finally {
      finish.resolve();
      await release;
      await next.owner.close();
    }
    expect(durable.snapshot(actor.tenantId).bindings[0]).toMatchObject({
      state: 'released',
      failure: null
    });
  });
});

it('returns an installation the system cleanup stopped, with the approval it already had', async () => {
  const peer = await loopbackPeer();
  const h = harness({ limits: { timeoutMs: 2_000 } });
  try {
    const { revision, row } = await activate(h, peer);
    const stopped = await h.service.disable(actor, row.id, row.controlVersion);
    // The process exits while a later activation is in flight.
    const operationId = newEntityId();
    await h.platformStore.transactStandard(actor.tenantId, (state) => {
      const current = state.installations.find((item) => item.id === stopped.id)!;
      const control = state.controls.find((item) => item.installationId === current.id)!;
      current.controlVersion++;
      current.desiredState = 'enabled';
      current.observedState = 'activating';
      control.phase = 'activating';
      control.operation = 'enable';
      control.operationId = operationId;
      control.acquisitions = [
        {
          key: `${current.id}:${current.controlVersion}:${COMPONENT_ID}`,
          componentId: COMPONENT_ID,
          packageId: current.packageId,
          controlVersion: current.controlVersion,
          resourceId: null,
          released: false
        }
      ];
      state.audits.push({
        id: newEntityId(),
        tenantId: actor.tenantId,
        actorId: actor.subjectId,
        actorKind: actor.subjectKind,
        installationId: current.id,
        packageId: current.packageId,
        at: new Date().toISOString(),
        action: 'enable_requested',
        detail: { controlVersion: current.controlVersion, operationId }
      });
    });
    expect(await h.service.reconcileTransitions()).toMatchObject({ completed: 1, failed: [] });
    const returned = await h.service.inspect(actor, stopped.id);
    expect(returned.installation).toMatchObject({
      desiredState: 'enabled',
      observedState: 'active'
    });
    expect(h.owner.readyComponents().map((ready) => ready.installationId)).toEqual([stopped.id]);
    const outcome = await h.owner.call(
      invocationFor(returned.installation, revision),
      COMPONENT_ID,
      'echo',
      { value: 'again' }
    );
    expect(outcome.record.state).toBe('succeeded');
    expect(text(outcome.record.result)).toContain('again');
  } finally {
    await h.owner.close().catch(() => undefined);
    await peer.close();
  }
});

it('release succeeds after local lease self-fence before durable lease expiry', async () => {
  const peer = await loopbackPeer();
  const durable = new InMemoryInstalledMcpStore();
  let storeUnavailable = false;
  const diagnostics: string[] = [];
  const store: InstalledMcpStore = {
    durability: 'durable',
    transact: (tenantId, mutate) => {
      if (storeUnavailable && !diagnostics.includes('lease_lost'))
        return Promise.reject(new Error('database unavailable'));
      return durable.transact(tenantId, mutate);
    },
    listRecoverable: (at) => {
      if (storeUnavailable && !diagnostics.includes('lease_lost'))
        return Promise.reject(new Error('database unavailable'));
      return durable.listRecoverable(at);
    }
  };
  const h = harness({
    installedStore: store,
    limits: { timeoutMs: 2_000, closeTimeoutMs: 400 },
    ownerLeaseTtlMs: 650,
    ownerLeaseRenewMs: 40,
    onOwnerDiagnostic: (event) => diagnostics.push(event.name)
  });
  try {
    const { row } = await activate(h, peer);
    const ctx = await contextOf(h, row);
    storeUnavailable = true;
    await until(() => diagnostics.includes('lease_lost'));
    await until(async () => (await peer.connections()) === 0);
    await until(() => (h.owner as unknown as { live: Map<string, unknown> }).live.size === 0);
    const beforeRelease = durable.snapshot(actor.tenantId).bindings[0]!;
    expect(Date.parse(beforeRelease.ownerLeaseUntil!)).toBeGreaterThan(Date.now());
    await h.owner.release(ctx);
    expect(durable.snapshot(actor.tenantId).bindings[0]).toMatchObject({
      state: 'released',
      failure: null
    });
  } finally {
    await h.owner.close().catch(() => undefined);
    await peer.close();
  }
});

it('close fences in-flight forInvocation before publishing a phantom live binding', async () => {
  const peer = await loopbackPeer();
  const h = harness({ limits: { timeoutMs: 2_000 } });
  const { revision, row } = await activate(h, peer);
  await h.owner.close();
  await until(async () => (await peer.connections()) === 0);

  const authEntered = Promise.withResolvers<void>();
  const authRelease = Promise.withResolvers<void>();
  const next = harness({
    platformStore: h.platformStore,
    installedStore: h.installedStore,
    intents: h.intents,
    secrets: h.secrets,
    artifacts: h.artifacts,
    limits: { timeoutMs: 2_000 }
  });
  const realAuth = next.service.authorizeComponent.bind(next.service);
  next.service.authorizeComponent = async (...args) => {
    authEntered.resolve();
    await authRelease.promise;
    return realAuth(...args);
  };
  try {
    const pendingCall = next.owner.call(
      invocationFor(row, revision, { callId: 'post-close-call' }),
      COMPONENT_ID,
      'echo',
      { value: 'late' }
    );
    await authEntered.promise;
    await next.owner.close();
    authRelease.resolve();
    expect(await code(pendingCall)).toBe('closed');
    expect(next.owner.readyComponents()).toEqual([]);
    expect(await peer.connections()).toBe(0);
    expect(snapshotOf(next).bindings[0]!.state).toBe('suspended');
  } finally {
    authRelease.resolve();
    await next.owner.close().catch(() => undefined);
    await peer.close();
  }
});
