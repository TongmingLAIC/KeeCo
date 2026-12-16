import { approveFixtureTools } from './helpers/fixture-tool-approval.js';
/**
 * V90 — MCP tool schema dynamic change.
 * WRITTEN, NOT RUN — the unified verification phase executes these.
 *
 * The real path, not a digest comparison: the installed MCP owner is live
 * against an official-SDK loopback peer, the peer changes its tools/list
 * catalog server-side, a real per-call list reconciles the owner's projection
 * (R08.6 observeCatalog), and startMcpDshToolSync mirrors the change into the
 * DSH ToolRuntime — a changed schema re-registers under a NEW capability
 * identity while the OLD registration is disposed, so a sealed binding made
 * against the old schema never points at the new one. Withdrawals drop
 * registrations; reappearances register again. The mirrored tools refuse
 * direct execution (sealed-dispatch rule, B06) and never touch the peer.
 *
 * The identity-digest determinism unit complement lives in
 * tests/v35-v60-tools-models-context-agent.test.ts (V90 case).
 */
import type { RunRecord } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { standardMcpPluginKey } from '@keeco/protocol-mcp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolDefinition, ToolRuntime } from '@keeco/harness/runtime/tools';
import { HarnessHost, ModuleResolver } from '@keeco/harness';
import { mcpToolIdentity, startMcpDshToolSync } from '@keeco/execution-plane';
import {
  COMPONENT_ID,
  PACKAGE_KEY,
  activate,
  actor,
  approveConnection,
  principal,
  harness,
  invocationFor,
  loopbackPeer,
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

const advertisedTools = ['confirm', 'echo', 'error', 'hang', 'unapproved', 'whoami'];
/** The peer can change or withdraw tools independently of the installation. */
const catalogWith = (echoOverride?: unknown): unknown[] => [
  echoOverride ?? {
    name: 'echo',
    description: 'Echo the value',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
      additionalProperties: false
    }
  },
  {
    name: 'whoami',
    description: 'Return the authorization header this server received',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  { name: 'hang', inputSchema: { type: 'object', properties: {} } },
  { name: 'error', inputSchema: { type: 'object', properties: {} } }
];

describe('V90 — MCP 工具 schema 动态变化（真实 owner + 真实 sync）', () => {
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

  it('a server-side schema change re-registers under a NEW identity; the old registration is disposed and never serves the new schema', async () => {
    const { revision, row } = await activate(h, peer);
    const registrations: { defs: readonly ToolDefinition[]; disposed: boolean }[] = [];
    const sync = startMcpDshToolSync({
      owner: h.owner,
      // A recording register over the REAL owner view — disposal is observable.
      register: (defs) => {
        const record = { defs, disposed: false };
        registrations.push(record);
        return () => {
          record.disposed = true;
        };
      },
      // No interval: this test drives resync() at the honest trigger points.
      pollMs: 0
    });
    try {
      // Installation exposes the advertised catalog; execution still requires a sealed operation.
      expect(registrations.flatMap(({ defs }) => defs.map(({ name }) => name)).sort()).toEqual(
        advertisedTools.map((name) => `mcp.${PACKAGE_KEY}.${COMPONENT_ID}.${name}`)
      );
      const echoName = `mcp.${PACKAGE_KEY}.${COMPONENT_ID}.echo`;
      const readyTool = () =>
        h.owner.readyComponents()[0]!.tools.find((tool) => tool.name === 'echo')!;
      const firstIdentity = mcpToolIdentity(readyTool());
      const firstEcho = registrations.find((r) => r.defs[0]!.name === echoName)!;
      expect(firstEcho).toBeDefined();

      // Server-side schema change: echo gains a required `tag` field and a new
      // description. A REAL per-call list reconciles the owner's projection.
      peer.catalog = catalogWith({
        name: 'echo',
        description: 'Echo the value, now strict',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string' }, tag: { type: 'string' } },
          required: ['value', 'tag'],
          additionalProperties: false
        }
      });
      await h.owner.listTools(invocationFor(row, revision), COMPONENT_ID);
      const changedTool = readyTool();
      expect(mcpToolIdentity(changedTool)).not.toBe(firstIdentity);
      sync.resync();
      // Count is stable: the OLD identity was disposed, the NEW one registered.
      expect(sync.registeredCount).toBe(4);
      expect(firstEcho.disposed).toBe(true);
      const liveEcho = registrations.filter((r) => !r.disposed && r.defs[0]!.name === echoName);
      expect(liveEcho).toHaveLength(1);
      const liveParams = liveEcho[0]!.defs[0]!.parameters as {
        properties: Record<string, unknown>;
      };
      expect(liveParams.properties).toHaveProperty('tag');
      // The identity the old sealed binding holds is gone from the registry:
      // no registration serves it, and the new registration's identity differs.
      expect(registrations.filter((r) => r.defs[0]!.name === echoName)).toHaveLength(2);

      // Server-side withdrawal: echo disappears from the catalog entirely.
      peer.catalog = catalogWith().slice(1);
      await h.owner.listTools(invocationFor(row, revision), COMPONENT_ID);
      sync.resync();
      expect(sync.registeredCount).toBe(3);
      expect(liveEcho[0]!.disposed).toBe(true);

      // Reappearance: the default catalog serves echo again; it re-registers.
      peer.catalog = null;
      await h.owner.listTools(invocationFor(row, revision), COMPONENT_ID);
      sync.resync();
      expect(sync.registeredCount).toBe(advertisedTools.length);
      const reborn = registrations.filter((r) => !r.disposed && r.defs[0]!.name === echoName);
      expect(reborn).toHaveLength(1);
      // The original schema identity is back (deterministic identity).
      expect(mcpToolIdentity(readyTool())).toBe(firstIdentity);
    } finally {
      sync.stop();
    }
  });

  it('routes duplicate installed names to the sealed connection through the real MCP owner', async () => {
    const first = await activate(h, peer);
    const installed = await h.service.install(actor, {
      packageId: first.revision.packageId,
      idempotencyKey: 'second-instance',
      scopeKind: 'user',
      scopeId: actor.subjectId
    });
    await approveConnection(h, installed, first.revision, peer.url, {
      headers: { Authorization: 'Bearer second-connection-fixture' }
    });
    const second = await h.service.enable(actor, installed.id, installed.controlVersion);
    const host = new HarnessHost();
    const generation = await host.prepare({
      publicationId: 'multi-instance',
      entries: [],
      moduleResolver: stubResolver
    });
    approveFixtureTools(
      generation.internalContext(),
      ...['whoami', 'echo', 'error'].map((name) => `mcp.${PACKAGE_KEY}.${COMPONENT_ID}.${name}`)
    );
    const tools = generation.internalContext().tools;
    const makeRun = (row: typeof second): RunRecord => {
      const invocation = invocationFor(row, first.revision);
      const plugin = {
        ...invocation.tool!.plugin!,
        provider: {
          kind: 'package',
          protocol: 'mcp',
          sourceId: row.id,
          sourceRevisionId: COMPONENT_ID
        }
      };
      return {
        id: newEntityId(),
        tenantId: principal.tenantId,
        workspaceId: principal.workspaceId,
        leaseGeneration: 1,
        binding: {
          principal: {
            tenantId: principal.tenantId,
            workspaceId: principal.workspaceId,
            subject: { kind: 'user', id: principal.subjectId },
            source: principal.source,
            delegatedBy: null
          },
          tools: [
            {
              ...invocation.tool,
              capability: `plugin.${standardMcpPluginKey(PACKAGE_KEY, COMPONENT_ID)}`,
              plugin
            }
          ]
        }
      } as unknown as RunRecord;
    };
    let run = makeRun(second);
    const sync = startMcpDshToolSync({
      owner: h.owner,
      register: (defs) => tools.register(defs[0]!),
      runFor: async () => run,
      pollMs: 0
    });
    const execute = (operation: string, args: Record<string, unknown> = {}) =>
      tools.execute({
        name: `mcp.${PACKAGE_KEY}.${COMPONENT_ID}.${operation}`,
        arguments: args,
        signal: new AbortController().signal,
        callId: newEntityId() as never
      });
    try {
      expect(h.owner.readyComponents()).toHaveLength(2);
      expect(sync.registeredCount).toBe(advertisedTools.length);
      const outcome = await execute('whoami');
      expect(outcome.isError).toBe(false);
      const admitted = vi.spyOn(h.intents, 'admit');
      const observedError = await execute('error');
      expect(observedError).toMatchObject({
        isError: true,
        error: { info: { code: 'MCP_TOOL_ERROR' } }
      });
      expect(JSON.stringify(observedError.content)).toContain('remote tool error');
      expect(JSON.stringify(observedError.content)).not.toMatch(
        /wireRequestIds|intentId|second-connection-fixture/
      );
      expect(admitted).toHaveBeenCalledTimes(1);
      expect(await h.intents.get(admitted.mock.calls[0]![0].identity)).toMatchObject({
        state: 'tool-error',
        sendAttempts: 1,
        result: { isError: true, content: [{ type: 'text', text: 'remote tool error' }] }
      });
      admitted.mockRestore();
      expect(peer.authorizations.at(-1)).toBe('Bearer second-connection-fixture');
      expect(JSON.stringify(outcome)).not.toContain('second-connection-fixture'); // credential redaction remains active
      const before = peer.calls.length;
      expect((await execute('echo', { wrong: 'not the approved schema' })).isError).toBe(true);
      expect(peer.calls).toHaveLength(before);
      await h.service.disable(actor, second.id, second.controlVersion);
      sync.resync();
      expect(sync.registeredCount).toBe(advertisedTools.length); // first installation remains discoverable
      expect((await execute('whoami')).isError).toBe(true); // second cannot fall back to first
      expect(peer.calls).toHaveLength(before);
      run = makeRun(first.row);
      const firstResult = await execute('whoami');
      expect(firstResult.isError).toBe(false);
      expect(peer.authorizations.at(-1)).not.toBe('Bearer second-connection-fixture');
    } finally {
      sync.stop();
      await host.close();
    }
  });

  it('the mirrored registration is live in a REAL ToolRuntime, refuses direct execution, and stop() withdraws it', async () => {
    await activate(h, peer);
    const host = new HarnessHost();
    const generation = await host.prepare({
      publicationId: 'pub-v90',
      entries: [],
      moduleResolver: stubResolver
    });
    const tools = generation.internalContext().get('tools') as ToolRuntime;
    const sync = startMcpDshToolSync({
      owner: h.owner,
      register: (defs) => tools.register(defs[0]!),
      pollMs: 0
    });
    try {
      const echoName = `mcp.${PACKAGE_KEY}.${COMPONENT_ID}.echo`;
      approveFixtureTools(generation.internalContext(), echoName);
      // The mirror registered on the real runtime and is model-visible.
      expect(tools.schemas().some((schema) => schema.name === echoName)).toBe(true);
      // Direct execution refuses: MCP tools/call dispatches only through the
      // sealed path — the native body is the fail-closed gate.
      const result = await tools.execute({
        callId: 'c-v90-direct' as never,
        name: echoName,
        arguments: { value: 'x' },
        signal: new AbortController().signal
      });
      expect(result.isError).toBe(true);
      if (result.isError) {
        expect(result.error.message).toMatch(/mcp_native_context_required/);
      }
      // The refusal never reached the peer.
      expect(peer.calls).toEqual([]);
      // stop() withdraws every mirrored registration from the real runtime.
      sync.stop();
      expect(tools.schemas().some((schema) => schema.name === echoName)).toBe(false);
      expect(tools.schemas().some((schema) => schema.name.startsWith('mcp.'))).toBe(false);
    } finally {
      // stop() is idempotent; host teardown happens with the runtime alive.
      sync.stop();
      await host.close();
    }
  });
});
