/**
 * R08: tools, Office and MCP dispatch on REAL invocation resources.
 *
 * The Office bridge no longer fabricates its invocation — the trusted
 * context is sealed from the run's ledger facts and the DSH call id, the
 * lease is a REAL harness lease on the generation running the run's sealed
 * publication (bindTrustedInvocation's first production shape), and the
 * identity is deterministic across retries. On the MCP side the served tool
 * projection reconciles from freshly observed server catalogs and
 * resources/prompts support is a structured statement from a public entry,
 * not a bare constant. WRITTEN, NOT RUN — the unified verification phase
 * (§20) executes these.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HarnessErrorCode,
  HarnessHost,
  ModuleResolver,
  type HarnessGeneration
} from '@keeco/harness';
import {
  bindTrustedInvocation,
  defineExecutorToolDefinitions,
  type TrustedInvocation
} from '@keeco/execution-plane';
import {
  MCP_RESOURCES_PROMPTS_REASON,
  MCP_RESOURCES_PROMPTS_SUPPORT
} from '@keeco/execution-plane';
import { mcpRuntimeCapabilityStatement } from '@keeco/protocol-mcp';
import type { InvocationContext } from '@keeco/protocol-mcp';
import {
  activate,
  harness,
  invocationFor,
  loopbackPeer,
  snapshotOf,
  type Harness,
  type LoopbackPeer
} from './fixtures/mcp-installed/helpers.js';

const stubResolver: ModuleResolver = new Proxy(new ModuleResolver({ mode: 'release' }), {
  get(t, p) {
    if (p === 'import') return () => Promise.reject(new Error('no modules'));
    if (p === 'add') return async () => undefined;
    const v = Reflect.get(t, p);
    return typeof v === 'function' ? v.bind(t) : v;
  }
}) as ModuleResolver;

/** Minimal ledger-sealed invocation context (what invocationOf produces). */
function invocationStub(callId: string, attemptId: string): InvocationContext {
  return {
    runId: 'run-office-1',
    callId,
    attemptId,
    generation: 4,
    bindingDigest: 'sha256:binding',
    principal: {
      tenantId: 'tenant-a',
      workspaceId: 'ws-a',
      subjectId: 'user-1',
      subjectKind: 'user',
      source: 'http-session'
    },
    modelIdentifier: null,
    modelCatalogId: null,
    modelSemanticDigest: null,
    agentReleaseId: null,
    tool: null
  };
}

describe('R08 — Office trusted invocation over a REAL harness lease', () => {
  let host: HarnessHost;
  afterEach(async () => {
    await host.close().catch(() => undefined);
  });

  /** The activated host AND the generation handle this test prepared. */
  async function activeHost(
    publicationId: string
  ): Promise<{ host: HarnessHost; generation: HarnessGeneration }> {
    host = new HarnessHost();
    const generation = await host.prepare({
      publicationId,
      entries: [],
      moduleResolver: stubResolver
    });
    await host.activate(generation, { publicationId });
    return { host, generation };
  }

  it('seals the invocation on a real lease of the generation running the sealed publication', async () => {
    const { host: active, generation } = await activeHost('pub-office-real');
    // The host's active view is by id (HarnessHost exposes activeGenerationId);
    // the object handle is the one this test prepared and activated.
    expect(active.activeGenerationId).toBe(generation.id);
    expect(generation.publicationId).toBe('pub-office-real');
    const caller = new AbortController();
    const trusted = await bindTrustedInvocation(active, generation!, {
      invocation: invocationStub('call_1', 'office:run-office-1:call_1'),
      attemptId: 'office:run-office-1:call_1',
      leaseGeneration: 4,
      publicationId: 'pub-office-real',
      bindingId: 'office:run-office-1',
      kind: 'tool',
      extraSignals: [caller.signal]
    });
    expect(trusted.generation).toBe(generation);
    expect(trusted.lease.facts).toMatchObject({
      publicationId: 'pub-office-real',
      bindingId: 'office:run-office-1',
      kind: 'tool'
    });
    expect(trusted.invocation.callId).toBe('call_1');
    expect(trusted.attempt.attemptId).toBe('office:run-office-1:call_1');
    expect(trusted.signal.aborted).toBe(false);
    // The caller's cancellation tightens the fused signal without releasing.
    caller.abort();
    expect(trusted.signal.aborted).toBe(true);
    expect(trusted.lease.isReleased).toBe(false);
    // Exact-once release: the second call shares the same completion.
    await trusted.release();
    expect(trusted.lease.isReleased).toBe(true);
    await expect(trusted.release()).resolves.toBeUndefined();
  });

  it('refuses — never fakes — a lease pinning a publication the live generation does not run', async () => {
    const { host: active, generation } = await activeHost('pub-office-real');
    expect(active.activeGenerationId).toBe(generation.id);
    // The old fabrication acquired with publicationId 'ledger-loop' and
    // caught the failure into a no-op lease. Real acquire refuses loudly.
    await expect(
      bindTrustedInvocation(active, generation, {
        invocation: invocationStub('call_2', 'office:run-office-1:call_2'),
        attemptId: 'office:run-office-1:call_2',
        leaseGeneration: 4,
        publicationId: 'ledger-loop',
        bindingId: 'office:run-office-1',
        kind: 'tool'
      })
    ).rejects.toThrow(/绑定锁定发布 ledger-loop，但代/);
    // No generation at all (the null-as-never case) is likewise a refusal.
    const dormant = new HarnessHost();
    await dormant.prepare({
      publicationId: 'pub-office-dormant',
      entries: [],
      moduleResolver: stubResolver
    });
    await expect(
      dormant.acquire({ publicationId: 'pub-office-dormant', bindingId: 'office:x', kind: 'tool' })
    ).rejects.toMatchObject({ fact: { code: HarnessErrorCode.instanceNotActive } });
    await dormant.close();
  });

  it('threads the DSH call id to the provider and derives a retry-stable attempt identity', async () => {
    const observed: { callId: string; attemptId: string }[] = [];
    const runId = 'run-office-1';
    const executor = {
      pluginKey: 'office',
      version: '1.0.0',
      operations: [
        {
          name: 'act',
          sideEffect: 'none' as const,
          handler: async (context: {
            invocation: InvocationContext;
            attempt: { attemptId: string };
          }) => {
            observed.push({
              callId: context.invocation.callId,
              attemptId: context.attempt.attemptId
            });
            return { ok: true };
          }
        }
      ],
      inputSchema: { properties: {} }
    };
    // The provider mirrors the app.ts derivation: attempt id = f(run, callId),
    // never the clock.
    const provider = async (input: { readonly callId: string }): Promise<TrustedInvocation> => {
      const attemptId = `office:${runId}:${input.callId}`;
      return {
        invocation: invocationStub(input.callId, attemptId),
        attempt: { attemptId, leaseGeneration: 4 },
        generation: null as never,
        lease: null as never,
        signal: new AbortController().signal,
        release: () => Promise.resolve()
      };
    };
    const definition = defineExecutorToolDefinitions(executor as never, provider as never, {
      namePrefix: 'office'
    })[0]!;
    expect(definition.name).toBe('office.act');
    const exec = (callId: string) =>
      ({ callId, agent: { id: 'session-1' }, signal: new AbortController().signal }) as never;
    await definition.execute({}, exec('call_stable'));
    await definition.execute({}, exec('call_stable'));
    // Same DSH call id → same sealed identity on every attempt (idempotent).
    expect(observed).toEqual([
      { callId: 'call_stable', attemptId: 'office:run-office-1:call_stable' },
      { callId: 'call_stable', attemptId: 'office:run-office-1:call_stable' }
    ]);
  });

  it('still refuses trusted-context keys carried by model arguments before the provider runs', async () => {
    let providerReached = false;
    const executor = {
      pluginKey: 'office',
      version: '1.0.0',
      operations: [{ name: 'act', sideEffect: 'none' as const, handler: async () => ({}) }],
      inputSchema: { properties: {} }
    };
    const definition = defineExecutorToolDefinitions(
      executor as never,
      (async () => {
        providerReached = true;
        throw new Error('unreachable');
      }) as never
    )[0]!;
    await expect(
      definition.execute({ tenantId: 'forged' }, {
        callId: 'c',
        signal: new AbortController().signal
      } as never)
    ).rejects.toThrow();
    expect(providerReached).toBe(false);
  });
});

describe('R08 — MCP runtime capability statement (public entry)', () => {
  it('derives support from the operations the runtime actually implements', () => {
    const statement = mcpRuntimeCapabilityStatement();
    expect(statement.operations).toEqual([
      'tools/list',
      'tools/call',
      'resources/list',
      'resources/templates/list',
      'resources/read'
    ]);
    const tools = statement.features.find((feature) => feature.feature === 'tools');
    expect(tools?.support).toBe('supported');
    // McpClientRuntime implements resources/list, resources/templates/list and
    // resources/read, so the statement must report resources as supported — a
    // bare `unsupported` here would contradict the runtime it claims to describe.
    const resources = statement.features.find((feature) => feature.feature === 'resources');
    expect(resources?.support).toBe('supported');
    expect(resources?.reason).toMatch(/resource\.list/);
    // prompts/get is genuinely unimplemented, so prompts stays unsupported.
    const prompts = statement.features.find((feature) => feature.feature === 'prompts');
    expect(prompts?.support).toBe('unsupported');
    expect(prompts?.reason).toMatch(/prompts\/get/);
  });

  it('stays truthful to a narrowed surface — no implemented list, no declared support', () => {
    const statement = mcpRuntimeCapabilityStatement({});
    expect(statement.operations).toEqual([]);
    expect(statement.features.find((feature) => feature.feature === 'tools')?.support).toBe(
      'unsupported'
    );
    expect(statement.features.find((feature) => feature.feature === 'resources')?.support).toBe(
      'unsupported'
    );
  });

  it('withholds resources support when the runtime implements only part of the family', () => {
    // Listing without reading is a catalog with no content; the family is not bridged.
    const statement = mcpRuntimeCapabilityStatement({ listResources: async () => [] });
    expect(statement.operations).toEqual(['resources/list']);
    expect(statement.features.find((feature) => feature.feature === 'resources')?.support).toBe(
      'unsupported'
    );
  });

  it('keeps the DSH projection tools-only even though the protocol runtime serves resources', () => {
    // The DSH harness registry registers component.tools only — it never
    // registers resource.list/resource.read — so its projection stays
    // unsupported regardless of the wider protocol statement.
    expect(MCP_RESOURCES_PROMPTS_SUPPORT).toBe('unsupported');
    expect(MCP_RESOURCES_PROMPTS_REASON).toMatch(/tools only/i);
    expect(MCP_RESOURCES_PROMPTS_REASON).not.toBe(
      mcpRuntimeCapabilityStatement().features.find((feature) => feature.feature === 'resources')
        ?.reason
    );
  });
});

describe('R08 — MCP served-tool projection reconciles from observed catalogs', () => {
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

  const tool = (
    name: string,
    description = `desc:${name}`,
    properties: Record<string, unknown> = {}
  ): unknown => ({
    name,
    description,
    inputSchema: { type: 'object', properties, additionalProperties: false }
  });

  it('a call re-lists and reconciles live + durable tool sets after a server-side change', async () => {
    const { revision, row } = await activate(h, peer);
    const before = h.owner.readyComponents()[0]!;
    expect(before.tools.map((entry) => entry.name).sort()).toEqual([
      'confirm',
      'echo',
      'error',
      'hang',
      'unapproved',
      'whoami'
    ]);

    // The server changes its catalog: echo gains a new description (a
    // capability-identity change) and hang/error are withdrawn.
    peer.catalog = [
      tool('echo', 'Echo the value (revised)', {
        value: { type: 'string' }
      }),
      tool('whoami'),
      tool('confirm'),
      tool('unapproved')
    ];
    const invocation = invocationFor(row, revision, { callId: 'call-reconcile-1' });
    const outcome = await h.owner.call(invocation, before.componentId, 'echo', {
      value: 'after-change'
    });
    expect(outcome.record.state).toBe('succeeded');

    // The projection (live AND durable) now tracks the observed catalog —
    // schema change recorded, withdrawals gone. Execution checks the sealed operation grant.
    const after = h.owner.readyComponents()[0]!;
    expect(after.tools.map((entry) => entry.name).sort()).toEqual([
      'confirm',
      'echo',
      'unapproved',
      'whoami'
    ]);
    expect(after.tools.find((entry) => entry.name === 'echo')?.description).toBe(
      'Echo the value (revised)'
    );
    const durable = snapshotOf(h).bindings.find(
      (binding) => binding.context.component.id === before.componentId
    );
    expect(durable?.tools.map((entry) => entry.name).sort()).toEqual([
      'confirm',
      'echo',
      'unapproved',
      'whoami'
    ]);

    // A known withdrawal is rejected before admission. A withdrawal learned
    // during an admitted call produces a durable refusal without a wire send.
    await expect(
      h.owner.call(
        invocationFor(row, revision, { callId: 'call-reconcile-2' }),
        before.componentId,
        'hang',
        {}
      )
    ).rejects.toMatchObject({ code: 'tool_not_approved' });
    peer.catalog = [tool('echo'), tool('confirm'), tool('unapproved')];
    const refused = await h.owner.call(
      invocationFor(row, revision, { callId: 'call-reconcile-3', attemptId: 'att_reconcile0003' }),
      before.componentId,
      'whoami',
      {}
    );
    expect(refused.replay).toBe(false);
    expect(refused.record.state).toBe('refused');
    expect(refused.record.failure).toBe('tool_missing');
    expect(refused.record.result).toBeNull();
    expect(peer.calls).toEqual([{ name: 'echo', arguments: { value: 'after-change' } }]);
  });

  it('a per-call listTools reconciles the projection too', async () => {
    const { revision, row } = await activate(h, peer);
    const component = h.owner.readyComponents()[0]!;
    peer.catalog = [tool('echo', 'Echo the value (listed)')];
    const listed = await h.owner.listTools(
      invocationFor(row, revision, { callId: 'call-list-1' }),
      component.componentId
    );
    expect(listed.map((entry) => entry.name)).toEqual(['echo']);
    const after = h.owner.readyComponents()[0]!;
    expect(after.tools.map((entry) => entry.name)).toEqual(['echo']);
    expect(after.tools[0]!.description).toBe('Echo the value (listed)');
  });

  it('leaves the projection untouched while the observed catalog matches the sealed set', async () => {
    const { revision, row } = await activate(h, peer);
    const component = h.owner.readyComponents()[0]!;
    const sealedAt = snapshotOf(h).bindings.find(
      (binding) => binding.context.component.id === component.componentId
    )?.updatedAt;
    await h.owner.listTools(
      invocationFor(row, revision, { callId: 'call-list-same' }),
      component.componentId
    );
    const durable = snapshotOf(h).bindings.find(
      (binding) => binding.context.component.id === component.componentId
    );
    expect(durable?.updatedAt).toBe(sealedAt);
  });
});
