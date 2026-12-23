import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@keeco/cordis';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { NativeAgentTools } from '@keeco/execution-plane';
import { openComposition } from '@keeco/plugins/composition';
import {
  activationBinding,
  InMemoryInteractionStore,
  LeaseManager
} from '@keeco/interaction-runtime';
import { createHumanInteractionLauncher } from '../../apps/api/src/interaction-human-launch.js';
import { BrowserHumanPort } from '@keeco/plugins/browser';
import { mountLocalComputer } from '../../apps/api/src/local-computer.js';
import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { ExecutionCommand } from '@keeco/contracts';
import type { CallRecord, ExecutionBinding, RunRecord, RunStore } from '@keeco/agent-runtime';
import type { InvocationContext } from '@keeco/agent-protocol';
import { COMPUTER_TOOL_WHITELIST, type ComputerToolContext } from '@keeco/plugins/computer-use';
import {
  ActiveBrowserResources,
  ComputerToolTarget,
  computerCapabilityIds,
  computerNativeToolSpecs,
  createComputerToolInvoker,
  type InteractionIdentityDirectory
} from '../../apps/api/src/interaction-compose.js';

/**
 * WP08 composition adapters — the production glue the API composition root
 * mounts for the computer family: whitelist projection (native tool specs +
 * capability ids), the native invoke path (ledger facts, pointer routing,
 * durable session↔resource association) and the sealed-dispatch
 * ExecutionTarget for legacy-ledger session runs. Mirrors the browser
 * invoker's cases in compose-adapters.test.ts; every refusal path asserts
 * the fail-closed boundary, not just the happy path.
 */

// ---- fixtures (same discipline as compose-adapters.test.ts: legacy user
// ids and authoritative account ids are DELIBERATELY distinct id spaces) ----

function fakeAccountDirectory(world: {
  accounts?: Record<string, { userId: string; tenantId: string }>;
  users?: Record<string, string>;
}): InteractionIdentityDirectory {
  const accounts = world.accounts ?? {};
  const users = world.users ?? {};
  return {
    kind: 'account',
    async subjectOfAuthentication() {
      return null;
    },
    async subjectOfUser(userId) {
      const accountId = users[userId];
      return accountId && accounts[accountId] ? accountId : null;
    },
    async ownerContextOfSubject(accountId) {
      return accounts[accountId] ?? null;
    }
  };
}

const principalOf = (userId: string) => ({
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  subject: { kind: 'user' as const, id: userId },
  source: 'http-session' as const,
  delegatedBy: null
});

const sessionContextOf = (sessionId: string) => ({
  sessionId,
  policyRevision: 7,
  digest: 'd',
  sourceInputSeq: 1,
  sections: []
});

const directoryOf = (userIds: string[]) => {
  const users: Record<string, string> = {};
  const accounts: Record<string, { userId: string; tenantId: string }> = {};
  for (const userId of userIds) {
    const accountId = `acct-${userId}`;
    users[userId] = accountId;
    accounts[accountId] = { userId, tenantId: 'tenant-a' };
  }
  return fakeAccountDirectory({ accounts, users });
};

function runRecord(overrides: {
  binding?: ExecutionBinding | null;
  principal?: RunRecord['input']['principal'];
  sessionContext?: RunRecord['input']['sessionContext'];
  status?: RunRecord['status'] | undefined;
}): RunRecord {
  const binding = (
    overrides.binding === undefined ? { bindingId: 'binding-1' } : overrides.binding
  ) as ExecutionBinding;
  return {
    id: newEntityId(),
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    idempotencyKey: 'key',
    idempotencyDigest: 'digest',
    binding,
    authority: 'harness',
    status: overrides.status ?? 'running',
    input: {
      ...(overrides.principal === undefined ? {} : { principal: overrides.principal }),
      ...(overrides.sessionContext === undefined
        ? {}
        : { sessionContext: overrides.sessionContext }),
      prompt: 'use the computer',
      tools: []
    },
    output: null,
    failure: null,
    budget: { maxCalls: 10, maxAttemptsPerCall: null, runDeadlineMs: null },
    usage: { callsCreated: 0, attemptsCreated: 0 },
    leaseGeneration: 1,
    barrier: { active: false, reason: null, targetCheckpointId: null },
    driverState: null,
    driverVersion: 0,
    createdAt: new Date('2026-10-16T00:00:00Z'),
    updatedAt: new Date('2026-10-16T00:01:00Z')
  } as unknown as RunRecord;
}

// ---- whitelist projection ----

describe('computerNativeToolSpecs / computerCapabilityIds', () => {
  it('projects the whole whitelist with the side-effect vocabulary mapping', () => {
    const specs = computerNativeToolSpecs();
    expect(specs.map((spec) => spec.id)).toEqual(COMPUTER_TOOL_WHITELIST.map((tool) => tool.id));
    const reads = new Set(
      COMPUTER_TOOL_WHITELIST.filter((tool) => tool.sideEffect === 'read').map((tool) => tool.id)
    );
    expect(reads.has('computer.observe')).toBe(true);
    for (const spec of specs)
      expect(spec.sideEffect).toBe(reads.has(spec.id) ? 'none' : 'external-unknown');
    for (const spec of specs) {
      expect(spec.description.length).toBeGreaterThan(0);
      expect(spec.schema).toBeTruthy();
    }
  });

  it('capability ids are the whitelist ids in order — the session-face mirror', () => {
    expect(computerCapabilityIds).toEqual(COMPUTER_TOOL_WHITELIST.map((tool) => tool.id));
    expect(computerCapabilityIds).toContain('computer.open');
    expect(computerCapabilityIds).toContain('computer.close');
  });
});

// ---- native invoke path ----

describe('createComputerToolInvoker', () => {
  it('derives scope/run context from the ledger run and maintains its OWN pointer', async () => {
    const active = new ActiveBrowserResources();
    const seen: Array<{ id: string; context: ComputerToolContext }> = [];
    const invoke = async (id: string, _args: unknown, context: ComputerToolContext) => {
      seen.push({ id, context });
      if (id === 'computer.open')
        return { opened: true, resourceId: 'res-9', observation: null, capabilities: null };
      if (id === 'computer.close') return { stop: null, close: { closed: true, leftovers: [] } };
      return { ok: true };
    };
    const invoker = createComputerToolInvoker({
      invoke,
      activeResources: active,
      directory: directoryOf(['user-9']),
      keecoGrant: async () => 'granted'
    });
    const run = runRecord({ principal: principalOf('user-9') });

    await expect(invoker('computer.observe', {}, run)).rejects.toThrow(
      /computer_resource_required/
    );

    await invoker('computer.open', { appRef: 'com.apple.calculator' }, run);
    expect(seen.at(-1)?.context).toMatchObject({
      scope: { tenantId: 'tenant-a', workspaceId: 'workspace-a' },
      run: {
        runId: run.id,
        subjectId: 'acct-user-9',
        policyRevision: 'run-authority:harness',
        grantRef: `run:${run.id}`
      }
    });
    expect(seen.at(-1)?.context.resourceId).toBeUndefined();

    await invoker('computer.act', {}, run);
    expect(seen.at(-1)?.context.resourceId).toBe('res-9');

    await invoker('computer.close', { reason: 'done' }, run);
    await expect(invoker('computer.observe', {}, run)).rejects.toThrow(
      /computer_resource_required/
    );
  });

  it('refuses a run with no execution principal (fail closed)', async () => {
    const invoker = createComputerToolInvoker({
      invoke: async () => ({}) as Record<string, unknown>,
      activeResources: new ActiveBrowserResources(),
      directory: directoryOf([])
    });
    await expect(invoker('computer.open', {}, runRecord({}))).rejects.toThrow(
      /computer_run_principal_required/
    );
  });

  it('persists the session↔resource association at computer.open; best-effort, session runs only', async () => {
    const recorded: Array<{ sessionId: string; resourceId: string; ownerSubjectId: string }> = [];
    let failRecording = false;
    const invoke = async (id: string, args: unknown) => {
      if (id !== 'computer.open') return { ok: true };
      if ((args as { refuse?: boolean }).refuse === true)
        return {
          opened: false,
          error: { code: 'capability_unavailable', message: 'no', recovery: 'reconfigure' }
        };
      return { opened: true, resourceId: 'res-1', observation: null, capabilities: null };
    };
    const invoker = createComputerToolInvoker({
      invoke,
      activeResources: new ActiveBrowserResources(),
      directory: directoryOf(['user-9']),
      keecoGrant: async () => 'granted',
      recordSessionResource: async (input) => {
        if (failRecording) throw new Error('index down');
        recorded.push(input);
      }
    });

    // No session context (trusted-local run) → no association to persist.
    const bare = runRecord({ principal: principalOf('user-9') });
    await invoker('computer.open', {}, bare);
    expect(recorded).toEqual([]);

    // Session run → one association with the AUTHORITATIVE account id.
    const sessioned = runRecord({
      principal: principalOf('user-9'),
      sessionContext: sessionContextOf('s-1')
    });
    await invoker('computer.open', {}, sessioned);
    expect(recorded).toEqual([
      { sessionId: 's-1', resourceId: 'res-1', ownerSubjectId: 'acct-user-9' }
    ]);

    // A refused open associates nothing.
    const refused = await invoker(
      'computer.open',
      { refuse: true },
      runRecord({ principal: principalOf('user-9'), sessionContext: sessionContextOf('s-2') })
    );
    expect((refused as { opened: boolean }).opened).toBe(false);
    expect(recorded).toHaveLength(1);

    // An index write failure never fails the already-open resource.
    failRecording = true;
    const stillOpened = await invoker(
      'computer.open',
      {},
      runRecord({ principal: principalOf('user-9'), sessionContext: sessionContextOf('s-3') })
    );
    expect((stillOpened as { opened: boolean }).opened).toBe(true);
    expect(recorded).toHaveLength(1);
  });

  it('does not call the driver after KeeCo authorization is denied or revoked', async () => {
    const seen: string[] = [];
    const invoke = async (id: string) => {
      seen.push(id);
      return { opened: true, resourceId: 'res-1' };
    };
    for (const grant of ['denied', 'revoked', 'unset', 'unknown'] as const) {
      const invoker = createComputerToolInvoker({
        invoke,
        activeResources: new ActiveBrowserResources(),
        directory: directoryOf(['user-9']),
        keecoGrant: async () => grant
      });
      await expect(
        invoker('computer.open', {}, runRecord({ principal: principalOf('user-9') }))
      ).rejects.toThrow(/keeco_authorization_/);
      await expect(
        invoker('computer.act', {}, runRecord({ principal: principalOf('user-9') }))
      ).rejects.toThrow(/keeco_authorization_/);
    }
    const missing = createComputerToolInvoker({
      invoke,
      activeResources: new ActiveBrowserResources(),
      directory: directoryOf(['user-9'])
    });
    await expect(
      missing('computer.observe', {}, runRecord({ principal: principalOf('user-9') }))
    ).rejects.toThrow('keeco_authorization_required');
    expect(seen).toEqual([]);
  });
});

// ---- sealed dispatch target ----

const BINDING_DIGEST = 'sha256:abc';

function invocationOf(run: RunRecord, _overrides?: Partial<InvocationContext>): InvocationContext {
  return {
    runId: run.id,
    callId: 'call-1',
    attemptId: 'attempt-1',
    generation: 1,
    bindingDigest: BINDING_DIGEST,
    principal: {
      tenantId: run.tenantId,
      workspaceId: run.workspaceId,
      subjectId: 'user-9',
      subjectKind: 'user',
      source: 'http-session'
    },
    modelIdentifier: null,
    modelCatalogId: null,
    modelSemanticDigest: null,
    agentReleaseId: null
  } as unknown as InvocationContext;
}

function computerRun(overrides?: {
  status?: RunRecord['status'] | undefined;
  tools?: Array<{ capability: string; capabilityVersion: string }>;
  sessionContext?: RunRecord['input']['sessionContext'];
}): RunRecord {
  return runRecord({
    status: overrides?.status,
    sessionContext: overrides?.sessionContext,
    principal: principalOf('user-9'),
    binding: {
      bindingId: 'binding-1',
      closureDigest: BINDING_DIGEST,
      tools: overrides?.tools ?? [{ capability: 'computer.act', capabilityVersion: '1.0.0' }]
    } as unknown as ExecutionBinding
  });
}

function storeWith(input: {
  run?: RunRecord | null;
  sessionOk?: boolean;
  calls?: CallRecord[];
}): Pick<RunStore, 'getRun' | 'revalidateSessionRun' | 'listCalls'> {
  const calls = input.calls ?? [
    {
      id: 'call-1',
      capabilityId: 'computer.act',
      generation: 1,
      status: 'dispatched',
      input: {
        toolCallId: 'reserved-1',
        invocation: 'reserved-context',
        action: { kind: 'activate', target: { targetRef: 'el:1', revision: 1 } }
      }
    } as unknown as CallRecord
  ];
  return {
    getRun: async () => input.run ?? null,
    revalidateSessionRun: async () =>
      input.sessionOk === false
        ? { ok: false, reason: 'revoked', message: 'session revoked' }
        : { ok: true },
    listCalls: async () => calls
  };
}

const commandFor = (run: RunRecord, overrides?: Record<string, unknown>): ExecutionCommand =>
  ({
    callId: 'call-1',
    attemptId: 'attempt-1',
    leaseGeneration: 1,
    capabilityId: 'computer.act',
    capabilityVersion: '1.0.0',
    input: { invocation: invocationOf(run) },
    idempotencyKey: 'key-1',
    deadlineMs: 60_000,
    authorization: {
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      subject: 'user-9',
      grants: []
    },
    target: { id: 'computer-tools', kind: 'local-trusted' as const },
    ...overrides
  }) as ExecutionCommand;

describe('ComputerToolTarget — declaration surface', () => {
  const target = new ComputerToolTarget({ store: storeWith({}) as RunStore, invoke: () => null });

  it('canExecute covers exactly the whitelist', () => {
    for (const tool of COMPUTER_TOOL_WHITELIST) expect(target.canExecute(tool.id)).toBe(true);
    expect(target.canExecute('browser.open')).toBe(false);
    expect(target.canExecute('model.generate')).toBe(false);
  });

  it('describeCapability projects version/side-effect and refuses to run unsealed', async () => {
    const capability = target.describeCapability('computer.observe');
    expect(capability).not.toBeNull();
    if (!capability) return;
    expect(capability.version).toBe('1.0.0');
    expect(capability.sideEffect).toBe('none');
    await expect(capability.run({})).rejects.toThrow(/sealed dispatch/);
    expect(target.describeCapability('browser.open')).toBeNull();
  });
});

describe('ComputerToolTarget — sealed dispatch', () => {
  it('executes through the committed call arguments and reports the honest effect', async () => {
    const run = computerRun();
    const seen: Array<{ id: string; args: unknown; callId?: string | undefined }> = [];
    const invoker = async (
      id: string,
      args: unknown,
      _run: RunRecord,
      _s: unknown,
      dispatch?: { callId: string }
    ) => {
      seen.push({ id, args, callId: dispatch?.callId });
      return { receipt: { execution: 'completed' } };
    };
    const target = new ComputerToolTarget({
      store: storeWith({ run }) as RunStore,
      invoke: () => invoker
    });
    const receipt = await target.execute(commandFor(run));
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.attemptId).toBe('attempt-1');
    expect(receipt.effectReport).toEqual({ sideEffect: 'external-unknown', completed: true });
    // User arguments come from the COMMITTED call, reserved keys stripped.
    expect(seen).toEqual([
      {
        id: 'computer.act',
        args: { action: { kind: 'activate', target: { targetRef: 'el:1', revision: 1 } } },
        callId: 'call-1'
      }
    ]);
  });

  it('a read capability reports sideEffect none on success', async () => {
    const run = computerRun({
      tools: [{ capability: 'computer.observe', capabilityVersion: '1.0.0' }]
    });
    const target = new ComputerToolTarget({
      store: storeWith({
        run,
        calls: [
          {
            id: 'call-obs',
            capabilityId: 'computer.observe',
            generation: 1,
            status: 'dispatched',
            input: { modes: ['ax'] }
          } as unknown as CallRecord
        ]
      }) as RunStore,
      invoke: () => async () => ({ observation: null })
    });
    const receipt = await target.execute(
      commandFor(run, {
        capabilityId: 'computer.observe',
        callId: 'call-obs',
        input: { invocation: { ...invocationOf(run), callId: 'call-obs' } }
      })
    );
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.effectReport).toEqual({ sideEffect: 'none', completed: true });
  });

  it('fail-closed boundaries: unknown capability, unbound invoker, wrong version, invocation mismatch', async () => {
    const run = computerRun();
    const store = storeWith({ run }) as RunStore;
    const bound = new ComputerToolTarget({ store, invoke: () => async () => ({}) });
    const unbound = new ComputerToolTarget({ store, invoke: () => null });

    const unknown = await bound.execute(commandFor(run, { capabilityId: 'browser.open' }));
    expect(unknown.outcome).toBe('failed');
    expect(unknown.error?.code).toBe('computer_tool_unavailable');

    const notBound = await unbound.execute(commandFor(run));
    expect(notBound.outcome).toBe('failed');
    expect(notBound.error?.code).toBe('computer_tool_unavailable');

    const wrongVersion = await bound.execute(commandFor(run, { capabilityVersion: '2.0.0' }));
    expect(wrongVersion.error?.code).toBe('computer_tool_unavailable');

    // The invocation envelope must match the claimed attempt/generation/call.
    const mismatchedCall = await bound.execute(
      commandFor(run, { input: { invocation: { ...invocationOf(run), callId: 'call-other' } } })
    );
    expect(mismatchedCall.error?.code).toBe('computer_tool_invocation_invalid');
  });

  it('binding liveness: dead run, digest drift, unsealed tool, revoked session, missing call', async () => {
    const invoke = async () => ({});
    const deadRun = await new ComputerToolTarget({
      store: storeWith({ run: computerRun({ status: 'failed' }) }) as RunStore,
      invoke: () => invoke
    }).execute(commandFor(computerRun({ status: 'failed' })));
    expect(deadRun.error?.code).toBe('computer_tool_binding_invalid');

    const drifted = computerRun();
    const digestDrift = await new ComputerToolTarget({
      store: storeWith({ run: drifted }) as RunStore,
      invoke: () => invoke
    }).execute(
      commandFor(drifted, {
        input: { invocation: { ...invocationOf(drifted), bindingDigest: 'sha256:other' } }
      })
    );
    expect(digestDrift.error?.code).toBe('computer_tool_binding_invalid');

    const unsealed = computerRun({ tools: [] });
    const notInBinding = await new ComputerToolTarget({
      store: storeWith({ run: unsealed }) as RunStore,
      invoke: () => invoke
    }).execute(commandFor(unsealed));
    expect(notInBinding.error?.code).toBe('computer_tool_binding_invalid');

    const sessionRun = computerRun({ sessionContext: sessionContextOf('s-1') });
    const revoked = await new ComputerToolTarget({
      store: storeWith({ run: sessionRun, sessionOk: false }) as RunStore,
      invoke: () => invoke
    }).execute(commandFor(sessionRun));
    expect(revoked.error?.code).toBe('session_authorization_revoked');

    const missing = await new ComputerToolTarget({
      store: storeWith({ run: computerRun(), calls: [] }) as RunStore,
      invoke: () => invoke
    }).execute(commandFor(computerRun()));
    expect(missing.error?.code).toBe('computer_tool_call_invalid');
  });
});

it.skipIf(process.platform === 'win32').each(['macos', 'windows'] as const)(
  '%s gates native desktop control, handback and revocation by plugin activation and session',
  async (platform) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-computer-protocol-'));
    const binaryPath = join(root, 'fixture.cjs');
    const source = `#!${process.execPath}
const lines = require('node:readline').createInterface({input:process.stdin})
let value = 'initial', desktop, selected = false
lines.on('line', line => {
  const {tool,args} = JSON.parse(line)
  if (tool==='attach_desktop') desktop=args.desktop_id
  if (tool==='kill_app' && desktop) process.exit(1)
  if (tool==='detach_desktop' && args.desktop_id===desktop) desktop=null
  const out = {
    get_desktop_state: desktop && desktop===args.desktop_id ? {
      surface_id:'view-display-1',window_bounds:{x:0,y:0,width:1,height:1},
      elements:args.catalog_only && args.human && selected
        ? [{element_token:'handoff-desktop',role:'AXButton',actions:['AXPress']}]
        : [{element_token:'view-window-42-99',role:'AXWindow',label:selected?'Selected':'Fixture',actions:['AXPress']}],
      ...(args.include_screenshot===false?{}:args.display_only?{capture_id:'desk-1',jpeg:Buffer.from('ffd8ffc0000b080001000101011100ffd9','hex').toString('base64')}:{capture_id:'desk-1',png:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='})
    } : {error:'unknown_desktop'},
    click: args.desktop_id===desktop && (args.human ? args.capture_id==='desk-1'||args.element_token==='handoff-desktop':args.element_token==='view-window-42-99') ?{effect:'confirmed'}:{error:'bad_target'},
    get_control_state: {state:'realtime'},
    await_desktop_task: {state:'ready'},
    check_permissions: {accessibility:true,screen_recording:true},
    list_apps:{apps:[{bundle_id:'test.fixture',name:'Fixture'}]},
    launch_app:{pid:42,windows:[{window_id:99}]},
    get_window_state:{elements:[{element_token:'input',element_index:0,role:'AXTextField',value}],
      ...(args.include_screenshot===false?{}:{capture_id:'image',png:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='})},
    set_value:{effect:'confirmed'}
  }
  if (tool==='click' && !args.human) selected=true
  if(tool==='set_value') value=args.value
  process.stdout.write(JSON.stringify(out[tool]??{})+'\\n')
})
`;
    const store = new InMemoryInteractionStore();
    const composition = openComposition(new Context(), [
      { id: 'keeco-computer', name: '@keeco/plugins/computer-use' }
    ]);
    const directory = { ...directoryOf(['owner']), kind: 'local-owner' as const };
    let run = runRecord({
      principal: principalOf('owner'),
      sessionContext: sessionContextOf(newEntityId())
    });
    const runs = new Map([[run.id, run]]);
    const ownerId = 'acct-owner',
      attachmentId = newEntityId();
    const stopListeners = new Set<() => void | Promise<void>>();
    let activation = new AbortController();
    const pluginBinding = {
      installationId: newEntityId(),
      packageId: newEntityId(),
      packageKey: platform + '-computer',
      packageDigest: 'sha256:' + 'a'.repeat(64),
      componentId: 'computer',
      resourceId: newEntityId(),
      controlVersion: 1
    };
    const operations = new Set<string>();
    const gate: Parameters<typeof mountLocalComputer>[0]['gate'] = {
      platform,
      enabled: () => !activation.signal.aborted,
      async acquire(operation) {
        const { signal } = activation;
        signal.throwIfAborted();
        operations.add(operation);
        return {
          binding: { ...pluginBinding },
          owner: { ownerId, userId: 'owner', tenantId: run.tenantId, deviceId: 'device' },
          signal,
          async assert() {
            signal.throwIfAborted();
          }
        };
      },
      onStop(notify) {
        stopListeners.add(notify);
        return () => stopListeners.delete(notify);
      }
    };
    const stop = async () => {
      activation.abort(Error('activation_revoked'));
      await Promise.all([...stopListeners].map((notify) => notify()));
    };
    let revision = 0,
      granted = false;
    const permissions = {
      async assertCall() {},
      async resourceAccessSetting() {
        return {
          enabled: granted,
          subjectId: ownerId,
          settingsRevision: revision,
          authorizationScope: { contextIds: ['owner'] }
        };
      },
      async setResourceAccess(
        _user: string,
        _capability: string,
        enabled: boolean,
        expected: number
      ) {
        expect(expected).toBe(revision);
        granted = enabled;
        return { enabled, revision: ++revision };
      }
    } as unknown as Parameters<typeof mountLocalComputer>[0]['permissions'];
    try {
      await writeFile(binaryPath, source, { mode: 0o700 });
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      const host = await mountLocalComputer({
        binary: {
          binaryPath,
          controllerPid: process.pid,
          sha256: createHash('sha256').update(source).digest('hex')
        },
        ownerId,
        gate,
        composition,
        store,
        directory,
        permissions,
        runs: { ...storeWith({}), getRun: async (id) => runs.get(id) ?? null },
        invocationIdFor: async () => newEntityId(),
        attachments: {
          async write() {
            return { attachmentId };
          },
          async open() {
            return { refused: 'not-found' };
          }
        }
      });
      expect(host?.tools.map((t) => t.id)).toEqual(computerCapabilityIds);
      const tools = new NativeAgentTools({
        store: new InMemoryRunStore(),
        coreToolIds: [],
        canUseDesktopTool: (id) => !id.startsWith('computer.') || gate.enabled(),
        contributions: host!.tools
      });
      expect(
        tools
          .toolSpecs()
          .filter((t) => t.id.startsWith('computer.'))
          .map((t) => t.id)
      ).toEqual(computerCapabilityIds);
      const call = (name: string, args: Record<string, unknown> = {}) => {
        const tool = host!.tools.find((t) => t.id === 'computer.' + name)!;
        return tool.run(tool.schema.parse(args), run, undefined, {
          callId: 'model-call-' + newEntityId()
        });
      };
      await expect(call('open')).rejects.toThrow(/启用/);
      await expect(host!.setting.set('other', true, 0)).rejects.toThrow(/owner/);
      expect((await host!.describeSnapshot()).value.providerId).toBe('keeco-' + platform);
      await host!.setting.set(ownerId, true, 0);
      const launch = createHumanInteractionLauncher({
        store,
        directory,
        workspaceId: run.workspaceId,
        assertSession: async () => {},
        browser: null,
        computer: { provider: host!.provider, nodeId: host!.nodeId, maxLive: 1, desktop: true },
        keecoGrant: host!.grant
      });
      const sessionId = run.input.sessionContext!.sessionId;
      const connect = () =>
        host!.withOpen(() =>
          launch(
            { kind: 'local-owner', ownerId, tenantId: run.tenantId, userId: 'owner' },
            { kind: 'computer', desktop: true, sessionId }
          )
        );
      const verifyStop = async (id: string) => {
        expect(host!.provider.activeResourceIds()).toEqual([id]);
        const revoked = vi.fn(async () => {});
        const remove = host!.onRevoked(revoked);
        if (platform === 'macos') {
          const list = host!.provider.applications.bind(host!.provider);
          vi.spyOn(host!.provider, 'applications').mockImplementationOnce(async () => {
            const apps = await list();
            await stop();
            return apps;
          });
          await expect(call('open')).rejects.toThrow('activation_revoked');
        } else await stop();
        expect(revoked).toHaveBeenCalledWith(id);
        remove();
        expect(host!.provider.activeResourceIds()).toEqual([]);
        expect((await store.getResource(id))?.status).toBe('closed');
        expect(host!.activeResources.resourceIdFor(sessionId)).toBeUndefined();
        expect(await store.listActiveLeases()).toHaveLength(0);
        expect(await host!.grant(ownerId)).toBe('revoked');
        expect(await host!.guard({ subjectId: ownerId, resourceId: id })).toHaveProperty('refused');
        expect(tools.canExecute('computer.open')).toBe(false);
        expect(tools.describeCapability('computer.open')).toBeNull();
        expect((await tools.filterDiscoverable(run, computerCapabilityIds)).size).toBe(0);
        await expect(host!.describeSnapshot()).rejects.toThrow(/插件/);
        await expect(host!.setting.set(ownerId, true, revision)).rejects.toThrow(/插件/);
        await expect(connect()).rejects.toThrow(/插件/);
        await expect(call('open')).rejects.toThrow(/plugin_unavailable/);
        expect(granted).toBe(true);
        activation = new AbortController();
        pluginBinding.controlVersion++;
        expect(tools.canExecute('computer.open')).toBe(true);
        await host!.releaseRun(run.id);
        await expect(call('open')).rejects.toThrow('activation_revoked');
        expect(await host!.guard({ subjectId: ownerId, resourceId: id })).toHaveProperty('refused');
        run = { ...run, id: newEntityId() };
        runs.set(run.id, run);
      };
      if (platform === 'windows') {
        await expect(call('open')).rejects.toThrow(/Windows/);
        expect(await host!.provider.applications()).toEqual([]);
        const { resourceId } = await connect();
        await expect(call('observe')).rejects.toThrow(/控制权/);
        await verifyStop(resourceId);
        expect((await connect()).resourceId).not.toBe(resourceId);
        await stop();
        await host!.setting.set(ownerId, false, revision);
        expect(granted).toBe(false);
        await host!.close();
        await tools.close();
        expect(stopListeners.size).toBe(0);
        return;
      }
      expect(await call('open')).toMatchObject({
        opened: false,
        apps: [{ appRef: 'test.fixture' }]
      });
      const opened = await call('open', { appRef: 'test.fixture' });
      expect(opened).toMatchObject({
        opened: true,
        observation: { targetRef: 'win:42:99', parts: [{ mode: 'ax' }] }
      });
      const resourceId = String(opened.resourceId);
      expect(host!.provider.activeResourceIds()).toEqual([resourceId]);
      const { observationId, revision: observed } = opened.observation as {
        observationId: string;
        revision: number;
      };
      const action = {
        kind: 'set_text',
        mode: 'replace',
        text: 'written',
        target: { observationId, revision: observed, targetRef: 'input' }
      };
      expect(
        host!.tools
          .find((t) => t.id === 'computer.act')!
          .schema.safeParse({ action, invocationId: newEntityId() }).success
      ).toBe(false);
      expect(await call('act', { action })).toMatchObject({ receipt: { effect: 'confirmed' } });
      const next = await call('observe', { modes: ['ax', 'image'] });
      expect(next).toMatchObject({
        parts: [{ nodes: [{ valuePreview: 'written' }] }, { mode: 'image' }],
        modelContentParts: [{ source: { attachmentId } }]
      });
      const leases = new LeaseManager({ store });
      const human = await leases.takeover({ resourceId, subjectId: ownerId, ttlMs: 10000 });
      if (human.status === 'refused') throw Error(human.reason);
      await expect(call('act', { action })).rejects.toThrow(/控制权/);
      const interrupted = (await store.getLease(human.revokedLeaseId!))!;
      const binding = activationBinding(
        (await store.getResource(resourceId))!,
        (await store.currentActivation(resourceId))!
      );
      const staleInput = host!.provider.act(
        {
          action: {
            kind: 'set_text',
            mode: 'replace',
            text: 'stale',
            target: {
              observationId: String(next.observationId),
              revision: Number(next.revision),
              targetRef: 'input'
            }
          }
        },
        {
          binding,
          subjectId: ownerId,
          runId: run.id,
          leaseId: interrupted.id,
          fence: Number(interrupted.fence),
          invocationId: newEntityId(),
          operationId: newEntityId(),
          argsDigest: '0'.repeat(64),
          policyRevision: 'policy',
          grantRef: 'run:' + run.id,
          deadline: new Date(Date.now() + 10000).toISOString()
        },
        new AbortController().signal
      );
      await expect(staleInput).rejects.toMatchObject({ code: 'permission_required' });
      await leases.revoke({ leaseId: human.lease.id, reason: 'handback' });
      await expect(call('act', { action })).rejects.toThrow(/控制权/);
      expect(await call('observe')).toMatchObject({
        targetRef: 'win:42:99',
        parts: [{ nodes: [{ valuePreview: 'written' }] }]
      });
      await host!.setting.set(ownerId, false, 1);
      expect(host!.provider.activeResourceIds()).toEqual([]);
      await expect(call('observe')).rejects.toThrow(/启用/);
      await host!.setting.set(ownerId, true, 2);
      const connected = await connect();
      expect(connected.desktop).toBe(true);
      const id = connected.resourceId;
      expect(host!.provider.activeResourceIds()).toEqual([id]);
      host!.activeResources.set(sessionId, id);
      await expect(call('observe')).rejects.toThrow(/控制权/);
      const controller = (await store.listResourceLeases(id)).find((l) => l.status === 'active')!;
      const port = new BrowserHumanPort({
        store,
        provider: host!.provider,
        native: true,
        useGuard: host!.guard,
        prepareAction: (action, envelope) => host!.provider.prepareHumanAction(action, envelope)
      });
      const menu = await port.observeLive(id, ['image']);
      expect(menu.parts).toMatchObject([{ mode: 'ax', nodes: [{ ref: 'view-window-42-99' }] }]);
      const desktopBinding = activationBinding(
        (await store.getResource(id))!,
        (await store.currentActivation(id))!
      );
      const capture = () =>
        host!.provider.captureLive(desktopBinding, {
          binding: desktopBinding,
          subjectId: ownerId,
          runId: run.id,
          leaseId: controller.id,
          fence: Number(controller.fence),
          invocationId: newEntityId(),
          operationId: newEntityId(),
          argsDigest: '0'.repeat(64),
          policyRevision: 'live-preview',
          grantRef: 'lease:' + controller.id,
          deadline: controller.deadlineAt
        });
      const preview = (await capture())!;
      expect(preview.mimeType).toBe('image/jpeg');
      expect(preview.pixels).toBeInstanceOf(Uint8Array);
      expect(preview.attachmentRef).not.toBe(attachmentId);
      expect(
        await port.execute({
          controllerToken: {
            leaseId: controller.id,
            fence: Number(controller.fence),
            subjectId: ownerId,
            resourceId: id,
            token: 'client'
          },
          action: {
            kind: 'pointer',
            action: 'click',
            x: 0,
            y: 0,
            frameRef: preview.frameRef,
            transformRevision: preview.transform.transformRevision,
            target: {
              observationId: menu.observationId,
              revision: menu.revision,
              targetRef: 'dom:any'
            }
          }
        })
      ).toMatchObject({ receipt: { effect: 'confirmed' } });
      await leases.revoke({ leaseId: controller.id, reason: 'handback' });
      await port.observeFresh(id);
      const desktop = await call('observe');
      expect(desktop).toMatchObject({
        targetRef: 'desktop',
        parts: [{ nodes: [{ label: 'Fixture' }] }]
      });
      await capture();
      expect(
        await call('act', {
          action: {
            kind: 'activate',
            target: {
              observationId: desktop.observationId,
              revision: desktop.revision,
              targetRef: 'view-window-42-99'
            }
          }
        })
      ).toMatchObject({ receipt: { effect: 'confirmed' } });
      expect(await call('observe')).toMatchObject({ parts: [{ nodes: [{ label: 'Selected' }] }] });
      const takeover = await leases.takeover({ resourceId: id, subjectId: ownerId, ttlMs: 60_000 });
      if (takeover.status === 'refused') throw Error(takeover.reason);
      const fence = Number(takeover.lease.fence);
      const picker = await port.observeLive(id, ['image']);
      await port.execute({
        controllerToken: {
          leaseId: takeover.lease.id,
          fence,
          subjectId: ownerId,
          resourceId: id,
          token: 'client'
        },
        action: {
          kind: 'activate',
          target: {
            observationId: picker.observationId,
            revision: picker.revision,
            targetRef: 'handoff-desktop'
          }
        }
      });
      const commit = host!.provider.prepareRealtime(id, fence)!;
      await leases.revoke({ leaseId: takeover.lease.id, reason: 'handback' });
      await host!.provider.clearDesktopControl(id, fence + 1);
      await port.observeFresh(id);
      await commit(fence + 1);
      expect(await call('observe')).toMatchObject({ desktopMode: 'realtime' });
      const live = (await store.listActiveLeases()).find((lease) => lease.resourceId === id)!;
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await vi.waitFor(async () => {
        const renewed = (await store.getLease(live.id))!;
        expect(Date.parse(renewed.deadlineAt)).toBeGreaterThan(Date.now() + 2 * 60_000);
      });
      vi.setSystemTime(Date.now() + 2 * 60_000);
      await host!.releaseRun(newEntityId());
      expect(await call('observe')).toMatchObject({ desktopMode: 'realtime' });
      expect((await store.getLease(live.id))!.status).toBe('active');
      runs.set(run.id, { ...run, status: 'succeeded' });
      await host!.releaseRun(run.id);
      expect(host!.provider.realtimeRun(id)).toBeNull();
      run = { ...run, id: newEntityId() };
      runs.set(run.id, run);
      expect(await call('observe')).toMatchObject({ desktopMode: 'background' });
      await call('close');
      expect(host!.provider.activeResourceIds()).toEqual([]);
      expect(operations).toEqual(new Set(computerCapabilityIds));
      const standalone = await call('open', { appRef: 'test.fixture' });
      await verifyStop(String(standalone.resourceId));
      expect(await call('open')).toMatchObject({ opened: false });
      await host!.close();
      expect(stopListeners.size).toBe(0);
      expect(tools.toolSpecs().some((t) => t.id.startsWith('computer.'))).toBe(false);
      await tools.close();
    } finally {
      vi.useRealTimers();
      await composition.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }
);
