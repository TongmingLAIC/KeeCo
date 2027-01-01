import type { NodeEffectRecord } from '@keeco/interaction-contracts';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { newEntityId } from '@keeco/ids';
import type {
  CloseReceipt,
  InteractionError,
  Observation,
  ProviderCapabilities,
  ResourceBinding,
  SemanticAction,
  WaitRequest
} from '@keeco/interaction-contracts';
import type {
  BrowserDriverProvider,
  DownloadOutcome,
  ObserveRequest,
  ResourceBindingOpen,
  TrustedExecutionEnvelope,
  TrustedResourceSpec,
  ValidatedAction,
  WaitResult
} from '@keeco/interaction-runtime';
import {
  BrokerResultSink,
  BrokerStaging,
  MemoryNodeJournal,
  NodeBrokerClient,
  NodeCapabilitiesCache,
  NodeDispatchExecutor,
  NodeRemoteLink,
  NodeWsClient,
  PairingAuthority,
  type NodeProviderReport
} from '@keeco/interaction-node';
import {
  INTERACTION_NODE_PATH,
  INTERACTION_NODE_PROTOCOL,
  registerInteractionNodeRoute
} from '../../apps/api/src/interaction-node-ws.js';
import {
  INTERACTION_NODE_BROKER_PREFIX,
  registerInteractionNodeBrokerRoute
} from '../../apps/api/src/interaction-node-broker.js';
import { NodeBrowserExecutor, RemoteBrowserProvider } from '@keeco/browser-use';

/**
 * WP10 remote-provider slice — the full remote browser loop over the REAL
 * control-plane socket binding and the REAL broker HTTP binding (no OS
 * processes here; the process-level restart/partition acceptance is
 * scripts/acceptance/remote-node-restart.mjs):
 *
 *   RemoteBrowserProvider (control plane) → NodeDispatchExecutor →
 *   registerInteractionNodeRoute (real WS upgrade) → NodeWsClient →
 *   NodeRemoteLink (journal dedupe) → NodeBrowserExecutor →
 *   NodeBrokerClient → registerInteractionNodeBrokerRoute (real HTTP) →
 *   BrokerStaging/BrokerResultSink → back to the provider call.
 *
 * What this pins beyond the protocol suites: digest-bound args actually
 * reach a real driver adapter face and its answers actually return; args
 * digest mismatch settles failed with an honest error; a disconnected node
 * refuses node_offline (observe) and reports it as a receipt (act); node
 * provider errors map to InteractionError/receipts; duplicate envelopes
 * (A10) still execute exactly once; file transfer refuses honestly without
 * dispatching anything.
 */

const AUTHORITY_DOMAIN = 'keeco.remote-provider.test';
const PROVIDER_ID = 'playwright';
const PROVIDER_VERSION = '1.64.0';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

// ---- fixtures -----------------------------------------------------------------

function fakeCapabilities(): ProviderCapabilities {
  return {
    protocolVersion: { major: 1, minor: 0 },
    providerId: PROVIDER_ID,
    providerVersion: PROVIDER_VERSION,
    surfaceKinds: ['web'],
    observationModes: ['dom', 'image'],
    actions: ['activate', 'set_text', 'key'],
    executionModes: ['foreground'],
    backgroundActions: [],
    viewTransports: ['cdp-screencast'],
    fileTransfer: { download: false, upload: false },
    inputModalities: ['mouse', 'keyboard'],
    platform: { os: 'macos', arch: 'arm64' },
    permissionStates: [],
    available: true
  };
}

function fakeObservation(binding: ResourceBinding): Observation {
  return {
    observationId: newEntityId(),
    resourceId: binding.resourceId,
    activationId: binding.activationId,
    generation: binding.generation,
    capturedAt: new Date().toISOString(),
    revision: 1,
    targetRef: 'tab:main',
    parts: [
      {
        mode: 'dom',
        truncated: false,
        frameRef: 'main',
        nodes: [{ ref: 'el:1', role: 'button', name: 'Go', actionable: true }]
      }
    ],
    truncated: false
  };
}

function fakeTee(binding: ResourceBinding): TrustedExecutionEnvelope {
  return {
    invocationId: newEntityId(),
    operationId: newEntityId(),
    subjectId: newEntityId(),
    runId: newEntityId(),
    binding,
    leaseId: newEntityId(),
    fence: 1,
    argsDigest: 'a'.repeat(64),
    policyRevision: 'remote-provider-test',
    deadline: new Date(Date.now() + 30_000).toISOString(),
    grantRef: 'test:grant'
  };
}

interface RecordedCall {
  op: string;
  args: unknown;
}

/** Real-shape fake driver: records every call, scripts failures per op. */
class FakeDriverProvider implements BrowserDriverProvider {
  readonly calls: RecordedCall[] = [];
  notedBindings: Array<{ resourceId: string; activationId: string; generation: number }> = [];
  failWith: Partial<Record<string, InteractionError>> = {};
  /** Store-minted canonical activation id this fake driver hands out. */
  readonly activationId: string;

  constructor(input?: { activationId?: string }) {
    this.activationId = input?.activationId ?? newEntityId();
  }

  describe(): Promise<ProviderCapabilities> {
    return Promise.resolve(fakeCapabilities());
  }

  registeredAttachRefs(): string[] {
    return ['host-a'];
  }

  sessionCount(): number {
    return this.calls.some((call) => call.op === 'open') ? 1 : 0;
  }

  async open(spec: TrustedResourceSpec, _signal: AbortSignal): Promise<ResourceBindingOpen> {
    this.calls.push({ op: 'open', args: spec });
    const failure = this.failWith['open'];
    if (failure) throw Object.assign(new Error(failure.message), failure);
    return {
      binding: {
        resourceId: spec.resourceId,
        activationId: this.activationId,
        generation: 1,
        nodeId: spec.nodeId,
        providerId: spec.providerId,
        providerVersion: spec.providerVersion
      },
      handleRef: 'fake-handle'
    };
  }

  async observe(
    binding: ResourceBinding,
    request: ObserveRequest,
    envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<Observation> {
    this.calls.push({ op: 'observe', args: { binding, request, envelope } });
    const failure = this.failWith['observe'];
    if (failure) throw Object.assign(new Error(failure.message), failure);
    return fakeObservation(binding);
  }

  async act(
    validated: ValidatedAction,
    envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): ReturnType<BrowserDriverProvider['act']> {
    this.calls.push({ op: 'act', args: { action: validated.action, envelope } });
    const failure = this.failWith['act'];
    if (failure)
      return {
        operationId: envelope.operationId,
        execution: 'rejected',
        effect: 'none',
        verification: 'not_checked',
        attachmentIds: [],
        errorCode: failure.code,
        errorDetail: failure.message
      };
    return {
      operationId: envelope.operationId,
      execution: 'completed',
      effect: 'possible',
      verification: 'not_checked',
      attachmentIds: []
    };
  }

  async wait(
    binding: ResourceBinding,
    request: WaitRequest,
    envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<WaitResult> {
    this.calls.push({ op: 'wait', args: { binding, request, envelope } });
    return { condition: request.condition, outcome: 'met' };
  }

  async navigate(
    binding: ResourceBinding,
    url: string,
    options?: { timeoutMs?: number }
  ): Promise<{ url: string; revision: number }> {
    this.calls.push({ op: 'navigate', args: { binding, url, options } });
    return { url, revision: 2 };
  }

  async navigationInfo(binding: ResourceBinding) {
    this.calls.push({ op: 'navigationInfo', args: binding });
    return { url: 'https://example.test/', title: 'Example', canGoBack: true, canGoForward: false };
  }
  async navigateHistory(binding: ResourceBinding, command: 'back' | 'forward' | 'reload') {
    this.calls.push({ op: 'navigateHistory', args: { binding, command } });
  }

  async tabs(
    binding: ResourceBinding
  ): Promise<Array<{ targetRef: string; url: string; title: string }>> {
    this.calls.push({ op: 'tabs', args: binding });
    return [{ targetRef: 'tab:main', url: 'https://example.test/', title: 'Example' }];
  }

  async read(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    budgetChars?: number
  ): Promise<{ text: string; truncated: boolean; revision: number }> {
    this.calls.push({ op: 'read', args: { binding, envelope, budgetChars } });
    return { text: 'example text', truncated: false, revision: 2 };
  }

  async collectDeliveries(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope
  ): Promise<DownloadOutcome[]> {
    this.calls.push({ op: 'collectDeliveries', args: { binding, envelope } });
    return [];
  }

  async uploadFromAttachment(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    input: { attachmentId: string; targetRef: string; observationRevision: number }
  ): Promise<void | InteractionError> {
    this.calls.push({ op: 'uploadFromAttachment', args: { binding, envelope, input } });
    return undefined;
  }

  async diagnostics(binding: ResourceBinding): Promise<{ console: unknown[]; network: unknown[] }> {
    this.calls.push({ op: 'diagnostics', args: binding });
    return { console: [], network: [] };
  }

  async close(binding: ResourceBinding, reason: string): Promise<CloseReceipt> {
    this.calls.push({ op: 'close', args: { binding, reason } });
    return {
      resourceId: binding.resourceId,
      activationId: binding.activationId,
      reason: 'user_stop',
      cleanedUp: true,
      leftovers: []
    };
  }

  noteBinding(resourceId: string, binding: { activationId: string; generation: number }): void {
    this.notedBindings.push({ resourceId, ...binding });
  }

  surfaceRevision(): number | null {
    return null;
  }
}

// ---- stack --------------------------------------------------------------------

interface RemoteStack {
  nodeId: string;
  provider: RemoteBrowserProvider;
  nodeDriver: FakeDriverProvider;
  staging: BrokerStaging;
  sink: BrokerResultSink;
  caps: NodeCapabilitiesCache;
  dispatcher: NodeDispatchExecutor;
  unacknowledged: NodeEffectRecord[];
  wsUrl: string;
  brokerBase: string;
  disconnect: () => Promise<void>;
  close: () => Promise<void>;
}

async function remoteStack(input?: { providerAlias?: string }): Promise<RemoteStack> {
  const pairedAlias = input?.providerAlias ?? PROVIDER_ID;
  const authority = new PairingAuthority();
  const issued = await authority.issuePairing({
    accountId: newEntityId(),
    deviceId: newEntityId(),
    kinds: ['browser'],
    providers: [pairedAlias],
    authorityDomain: AUTHORITY_DOMAIN,
    ttlMs: 60_000,
    now: Date.now()
  });
  const nodeId = newEntityId();
  const consumed = await authority.consumePairing({ code: issued.code, nodeId, now: Date.now() });
  if (consumed.status !== 'issued') throw new Error('pairing refused: ' + consumed.reason);
  const secret = consumed.credential.secret;

  const staging = new BrokerStaging();
  const sink = new BrokerResultSink();
  const caps = new NodeCapabilitiesCache();
  const dispatcher = new NodeDispatchExecutor();
  const unacknowledged: NodeEffectRecord[] = [];

  const app = Fastify({ logger: false });
  await app.register(websocket, {
    options: {
      handleProtocols: (protocols: Set<string>) =>
        protocols.has(INTERACTION_NODE_PROTOCOL) ? INTERACTION_NODE_PROTOCOL : false
    }
  });
  const registry = registerInteractionNodeRoute(app, {
    authority,
    authorityDomain: AUTHORITY_DOMAIN,
    onUnacknowledgedEffect: (effect) => {
      unacknowledged.push(effect);
    },
    onReceipt: (message) => dispatcher.acceptReceipt(message)
  });
  dispatcher.bindRegistry(registry);
  registerInteractionNodeBrokerRoute(app, {
    authority,
    staging,
    results: sink,
    capabilities: caps
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP listener');
  const port = address.port;
  cleanup.push(() => app.close());

  // Node side: real WS client + real link + real executor over the fake driver.
  const activationId = newEntityId();
  const nodeDriver = new FakeDriverProvider({ activationId });
  const broker = new NodeBrokerClient({
    baseUrl: `http://127.0.0.1:${port}${INTERACTION_NODE_BROKER_PREFIX}`,
    nodeId,
    secret
  });
  const executor = new NodeBrowserExecutor({ provider: nodeDriver, broker });
  const link = new NodeRemoteLink({
    claims: consumed.credential.claims,
    secret,
    journal: new MemoryNodeJournal(),
    executor,
    freshnessMs: 120_000
  });
  const client = new NodeWsClient({
    url: `ws://127.0.0.1:${port}${INTERACTION_NODE_PATH}`,
    claims: consumed.credential.claims,
    secret,
    link
  });
  const connected = await client.connect();
  if (connected.status !== 'connected')
    throw new Error('node connect refused: ' + connected.refusal.kind);
  registry.sessionFor(nodeId); // the route registers on hello; nothing else to do
  cleanup.push(() => {
    client.close();
    return Promise.resolve();
  });

  // Node pushes its real provider facts through the real broker route.
  const described = await nodeDriver.describe();
  const report: NodeProviderReport = {
    providerId: PROVIDER_ID,
    providerVersion: PROVIDER_VERSION,
    available: true,
    attachRefs: ['host-a'],
    capabilities: described
  };
  const pushed = await broker.putCapabilities({ providers: [report] });
  // A deliberately mis-scoped pairing (the out-of-scope test) is refused at
  // the push boundary too — only the normal pairing requires push success.
  if (pushed.status !== 'ok' && pairedAlias === PROVIDER_ID)
    throw new Error('capabilities push failed: ' + pushed.status);

  const provider = new RemoteBrowserProvider({
    nodeId,
    providerId: PROVIDER_ID,
    dispatch: dispatcher,
    staging,
    results: sink,
    capabilities: caps,
    bindingOf: async () => ({ activationId, generation: 1 })
  });

  return {
    nodeId,
    provider,
    nodeDriver,
    staging,
    sink,
    caps,
    dispatcher,
    unacknowledged,
    wsUrl: `ws://127.0.0.1:${port}${INTERACTION_NODE_PATH}`,
    brokerBase: `http://127.0.0.1:${port}${INTERACTION_NODE_BROKER_PREFIX}`,
    /** Drop the node's WS link only — the control plane keeps serving. */
    disconnect: async () => {
      client.close();
      // The route unregisters on its socket-close event; wait for that
      // observation so the next dispatch sees the honest refusal, not a
      // race against the close handshake.
      for (let attempt = 0; attempt < 250; attempt++) {
        if (registry.sessionFor(nodeId) === null) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('node socket never unregistered');
    },
    close: async () => {
      client.close();
      await app.close();
    }
  };
}

function fakeSpec(nodeId: string): TrustedResourceSpec {
  return {
    resourceId: newEntityId(),
    kind: 'browser',
    providerId: PROVIDER_ID,
    providerVersion: PROVIDER_VERSION,
    nodeId,
    launchMode: 'isolated'
  };
}

// ---- suite --------------------------------------------------------------------

describe('WP10 remote browser provider — full loop over real bindings', () => {
  it('describes from the node-pushed capabilities, not from config guesses', async () => {
    const stack = await remoteStack();
    const described = await stack.provider.describe();
    expect(described.available).toBe(true);
    expect(described.providerId).toBe(PROVIDER_ID);
    expect(described.providerVersion).toBe(PROVIDER_VERSION);
    expect(stack.provider.registeredAttachRefs()).toEqual(['host-a']);
  });

  it('round-trips open/observe/act/tabs/read/close with journal-deduped executions', async () => {
    const stack = await remoteStack();
    const spec = fakeSpec(stack.nodeId);

    const opened = await stack.provider.open(spec, AbortSignal.timeout(5_000));
    expect(opened.handleRef).toBe('fake-handle');
    expect(opened.binding.resourceId).toBe(spec.resourceId);
    expect(stack.nodeDriver.notedBindings).toEqual([
      { resourceId: spec.resourceId, activationId: opened.binding.activationId, generation: 1 }
    ]);

    const observed = await stack.provider.observe(
      opened.binding,
      { modes: ['dom'] },
      fakeTee(opened.binding),
      AbortSignal.timeout(5_000)
    );
    expect(observed.parts[0]?.mode).toBe('dom');
    expect(observed.resourceId).toBe(spec.resourceId);

    const acted = await stack.provider.act(
      {
        action: {
          kind: 'activate',
          target: { observationId: observed.observationId, targetRef: 'el:1', revision: 1 }
        } as SemanticAction
      },
      fakeTee(opened.binding),
      AbortSignal.timeout(5_000)
    );
    expect(acted.execution).toBe('completed');
    expect(acted.effect).toBe('possible');

    const tabs = await stack.provider.tabs(opened.binding);
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.title).toBe('Example');

    const read = await stack.provider.read(opened.binding, fakeTee(opened.binding), 512);
    expect(read.text).toBe('example text');

    const closed = await stack.provider.close(opened.binding, 'user_stop');
    expect(closed.cleanedUp).toBe(true);

    // Exactly one execution per op — the journal deduped nothing because
    // nothing was duplicated; the driver saw each call exactly once.
    const ops = stack.nodeDriver.calls.map((call) => call.op);
    expect(ops).toEqual(['open', 'observe', 'act', 'tabs', 'read', 'close']);
  });

  it('round-trips history facts and all history commands through the node broker', async () => {
    const stack = await remoteStack();
    const opened = await stack.provider.open(fakeSpec(stack.nodeId), AbortSignal.timeout(5000));
    expect(await stack.provider.navigationInfo(opened.binding)).toMatchObject({
      canGoBack: true,
      canGoForward: false
    });
    for (const command of ['back', 'forward', 'reload'] as const)
      await stack.provider.navigateHistory(opened.binding, command);
    expect(
      stack.nodeDriver.calls
        .filter((c) => c.op === 'navigateHistory')
        .map((c) => (c.args as { command: string }).command)
    ).toEqual(['back', 'forward', 'reload']);
    await stack.provider.close(opened.binding, 'user_stop');
  });

  it('an out-of-scope pairing refuses the dispatch before anything executes', async () => {
    // Pair the node for a DIFFERENT provider alias: the session's scope
    // check refuses out_of_scope, which the provider surfaces as the honest
    // capability_unavailable — never a silent local fallback.
    const stack = await remoteStack({ providerAlias: 'other-driver' });
    const spec = fakeSpec(stack.nodeId);
    await expect(stack.provider.open(spec, AbortSignal.timeout(5_000))).rejects.toThrow(
      /节点拒绝派发（out_of_scope）/
    );
    expect(stack.nodeDriver.calls).toHaveLength(0);
  });

  it('args digest mismatch settles failed with an honest invalid_request error', async () => {
    const stack = await remoteStack();
    const spec = fakeSpec(stack.nodeId);
    const opened = await stack.provider.open(spec, AbortSignal.timeout(5_000));

    // Corrupt the staged args for the NEXT invocation: the node fetches,
    // digest fails, the operation settles failed and the provider call
    // throws the honest error instead of executing garbage.
    const originalStage = stack.staging.take.bind(stack.staging);
    let corrupted = false;
    (stack.staging as unknown as { take: unknown }).take = (
      invocationId: string,
      argsDigest: string
    ) => {
      const result = originalStage(invocationId, argsDigest);
      if (result.status === 'hit' && !corrupted) {
        corrupted = true;
        return { status: 'hit', args: { op: 'observe', tampered: true } };
      }
      return result;
    };

    await expect(
      stack.provider.observe(
        opened.binding,
        { modes: ['dom'] },
        fakeTee(opened.binding),
        AbortSignal.timeout(5_000)
      )
    ).rejects.toThrow('暂存参数摘要不匹配');
    // The driver never executed the tampered call.
    expect(
      stack.nodeDriver.calls.some(
        (call) => call.args !== null && JSON.stringify(call.args).includes('tampered')
      )
    ).toBe(false);
  });

  it('a disconnected node refuses node_offline (observe) and reports a receipt (act)', async () => {
    const stack = await remoteStack();
    const spec = fakeSpec(stack.nodeId);
    const opened = await stack.provider.open(spec, AbortSignal.timeout(5_000));
    await stack.disconnect();

    await expect(
      stack.provider.observe(
        opened.binding,
        { modes: ['dom'] },
        fakeTee(opened.binding),
        AbortSignal.timeout(5_000)
      )
    ).rejects.toThrow(/远端节点不可达/);

    const acted = await stack.provider.act(
      {
        action: {
          kind: 'activate',
          target: { observationId: newEntityId(), targetRef: 'el:1', revision: 1 }
        } as SemanticAction
      },
      fakeTee(opened.binding),
      AbortSignal.timeout(5_000)
    );
    expect(acted.execution).toBe('unknown');
    expect(acted.effect).toBe('possible');
    expect(acted.errorCode).toBe('node_offline');
  });

  it('node provider failures map to honest receipts without losing the effect class', async () => {
    const stack = await remoteStack();
    const spec = fakeSpec(stack.nodeId);
    const opened = await stack.provider.open(spec, AbortSignal.timeout(5_000));
    stack.nodeDriver.failWith['act'] = {
      code: 'target_changed',
      message: 'target replaced mid-action',
      recovery: 'reobserve',
      retryable: true
    };
    const acted = await stack.provider.act(
      {
        action: {
          kind: 'activate',
          target: { observationId: newEntityId(), targetRef: 'el:1', revision: 1 }
        } as SemanticAction
      },
      fakeTee(opened.binding),
      AbortSignal.timeout(5_000)
    );
    // The node provider's OWN refused receipt passes through the remote
    // loop unchanged — the same contract the local driver follows.
    expect(acted.execution).toBe('rejected');
    expect(acted.errorCode).toBe('target_changed');
  });

  it('file operations reach the node provider through the authenticated invocation', async () => {
    const stack = await remoteStack();
    const spec = fakeSpec(stack.nodeId);
    const opened = await stack.provider.open(spec, AbortSignal.timeout(5_000));
    const before = stack.nodeDriver.calls.length;
    const deliveries = await stack.provider.collectDeliveries(
      opened.binding,
      fakeTee(opened.binding)
    );
    expect(deliveries).toEqual([]);
    const upload = await stack.provider.uploadFromAttachment(
      opened.binding,
      fakeTee(opened.binding),
      {
        attachmentId: newEntityId(),
        targetRef: 'el:1',
        observationRevision: 1
      }
    );
    expect(upload).toBeUndefined();
    expect(stack.nodeDriver.calls.slice(before).map((call) => call.op)).toEqual([
      'collectDeliveries',
      'uploadFromAttachment'
    ]);
  });

  it('broker auth: a tampered proof is refused 401 and never reads staged args', async () => {
    const stack = await remoteStack();
    // Sign the material for one path but call another: the route must 401.
    const response = await fetch(
      `${stack.brokerBase}/args/${newEntityId()}?digest=${'b'.repeat(64)}`,
      {
        headers: {
          'x-keeco-node': stack.nodeId,
          'x-keeco-timestamp': String(Date.now()),
          'x-keeco-nonce': 'n-' + randomBytes(8).toString('hex'),
          'x-keeco-proof': 'f'.repeat(64)
        }
      }
    );
    expect(response.status).toBe(401);
    await response.text();
  });
});
