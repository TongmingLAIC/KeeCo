import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { InteractionError, ProviderCapabilities } from '@keeco/interaction-contracts';
import { OBSERVATION_IMAGE_MAX_BYTES } from '@keeco/interaction-contracts';
import type { OwnedAttachmentPort, TrustedExecutionEnvelope } from '@keeco/interaction-runtime';
import {
  CUA_EXIT_PERMISSIONS_PENDING,
  CUA_EXIT_TOOL_ERROR,
  CuaDriverCliClient,
  CuaProvider,
  type CuaCallResult
} from '@keeco/computer-use-cua';

/**
 * WP08 — the CuaProvider contract mapping over a scripted CLI client. The
 * pinned binary never runs here: these cases pin the MAPPING (driver tool
 * args, exit-code semantics, coordinate spaces, registry lifecycle), which
 * is the adapter's whole job. The real-binary vertical lives in
 * scripts/acceptance/computer-use-vertical.mjs (TCC-gated, refuses honest
 * when ungranted).
 */

/** Scripted transport: queue of per-tool responses plus a call log. */
class ScriptedClient extends CuaDriverCliClient {
  readonly calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  readonly responses = new Map<
    string,
    unknown | (() => unknown) | { exit: number; text: string }
  >();
  stagedFile: Buffer = pngBytes(1600, 1000);

  constructor() {
    super({ binaryPath: '/nonexistent/scripted' });
    this.responses.set('bring_to_front', { activated: true });
    this.responses.set('list_windows', { windows: [{ window_id: 77 }] });
  }

  override async call(tool: string, args: Record<string, unknown>): Promise<CuaCallResult> {
    this.calls.push({ tool, args });
    const scripted = this.responses.get(tool);
    if (scripted === undefined)
      return { ok: false, kind: 'transport', message: `no script for ${tool}` };
    if (typeof scripted === 'function') {
      const json = scripted();
      return { ok: true, json };
    }
    if ('exit' in (scripted as { exit?: number })) {
      const failure = scripted as { exit: number; text: string };
      if (failure.exit === CUA_EXIT_PERMISSIONS_PENDING)
        return { ok: false, kind: 'permission_pending', message: failure.text };
      if (failure.exit === CUA_EXIT_TOOL_ERROR)
        return { ok: false, kind: 'tool_error', message: failure.text };
      return { ok: false, kind: 'transport', message: failure.text };
    }
    return { ok: true, json: scripted };
  }

  override async stageDir(): Promise<string> {
    return '/staged';
  }

  override async readStaged(): Promise<Uint8Array> {
    return new Uint8Array(this.stagedFile);
  }

  override async dropStaged(): Promise<void> {}
}

/** Minimal PNG container (magic + IHDR) — enough for admitMedia's header parse. */
function pngBytes(width: number, height: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[24] = 8;
  header[25] = 0;
  return header;
}

function memoryAttachments(): OwnedAttachmentPort {
  return {
    async write() {
      return { attachmentId: newEntityId() };
    },
    async open() {
      return { refused: 'not-found' as const };
    }
  };
}

const GRANTED = {
  accessibility: 'granted',
  screen_recording: 'granted'
};

const WINDOW_STATE = {
  structuredContent: {
    capture_id: 'cap-1',
    window_bounds: { x: 100, y: 50, width: 800, height: 500 },
    screenshot_width: 1600,
    screenshot_height: 1000,
    screenshot_scale: 2,
    element_count: 2,
    elements: [
      {
        element_token: '^sabcd1234:1',
        element_index: 0,
        role: 'button',
        label: 'Compute',
        frame: { x: 120, y: 90, w: 60, h: 24 },
        actions: ['click', 'set_value']
      },
      {
        element_token: '^sabcd1234:2',
        element_index: 1,
        role: 'textField',
        label: 'Display',
        value: '42',
        frame: { x: 120, y: 70, w: 200, h: 20 },
        parent_index: 0
      }
    ]
  }
};

function providerOf(client: ScriptedClient): CuaProvider {
  return new CuaProvider({
    client,
    version: '0.34.1',
    attachments: memoryAttachments()
  });
}

function errorOf(promise: Promise<unknown>): Promise<InteractionError> {
  return promise.then(
    () => {
      throw new Error('expected the call to throw');
    },
    (error: unknown) => error as InteractionError
  );
}

const ACCOUNT = '0192f6a1-2b3c-7d4e-9a1b-3c4d5e6f7a81';
const RUN_ID = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8192';

async function openAppSession(client: ScriptedClient, provider: CuaProvider) {
  client.responses.set('launch_app', {
    pid: 4242,
    launch_state: 'running',
    windows: [{ window_id: 77, title: 'Calculator' }]
  });
  const spec = {
    resourceId: newEntityId(),
    kind: 'computer' as const,
    providerId: 'cua',
    providerVersion: '0.34.1',
    nodeId: 'node-1',
    launchMode: 'isolated' as const,
    appRef: 'com.apple.calculator'
  };
  return { binding: (await provider.open(spec, new AbortController().signal)).binding, spec };
}

function envelopeOf(resourceId: string) {
  return {
    invocationId: newEntityId(),
    operationId: newEntityId(),
    subjectId: ACCOUNT,
    runId: RUN_ID,
    binding: {
      resourceId,
      activationId: resourceId,
      generation: 1,
      nodeId: 'node-1',
      providerId: 'cua',
      providerVersion: '0.34.1'
    },
    leaseId: newEntityId(),
    fence: 1,
    argsDigest: '0'.repeat(64),
    policyRevision: 'policy-x',
    deadline: new Date(Date.now() + 60_000).toISOString(),
    grantRef: 'grant-x'
  };
}

describe('WP08 cua provider — capability probe', () => {
  it('reports available when both TCC grants stand, with the pinned identity', async () => {
    const client = new ScriptedClient();
    client.responses.set('check_permissions', GRANTED);
    const provider = providerOf(client);
    const capabilities: ProviderCapabilities = await provider.describe();
    const probe = await provider.describeSnapshot();
    expect(probe.value).toBe(capabilities);
    expect(probe.at).toBeGreaterThan(0);
    expect((await provider.describeSnapshot()).at).toBe(probe.at);
    expect(client.calls.filter(({ tool }) => tool === 'check_permissions')).toHaveLength(1);
    expect(capabilities.available).toBe(true);
    expect(capabilities.providerId).toBe('cua');
    expect(capabilities.providerVersion).toBe('0.34.1');
    expect(capabilities.observationModes).toEqual(['ax', 'image']);
    expect(capabilities.permissionStates).toEqual([
      { permission: 'accessibility', state: 'granted' },
      { permission: 'screen_capture', state: 'granted' }
    ]);
  });

  it('reports unavailable with the exact user-action recovery path on a denied gate', async () => {
    const client = new ScriptedClient();
    client.responses.set('check_permissions', {
      accessibility: 'denied',
      screen_recording: 'prompt'
    });
    const capabilities = await providerOf(client).describe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.availabilityReason).toContain('Accessibility=denied');
    expect(capabilities.availabilityReason).toContain('Screen Recording=prompt');
    expect(capabilities.availabilityReason).toContain('user action');
  });

  it('maps exit 75 (daemon TCC refusal) to unavailable, not to a crash', async () => {
    const client = new ScriptedClient();
    client.responses.set('check_permissions', {
      exit: CUA_EXIT_PERMISSIONS_PENDING,
      text: 'permissions pending'
    });
    const capabilities = await providerOf(client).describe();
    expect(capabilities.available).toBe(false);
  });
});

describe('Native desktop control', () => {
  const window = 'view-window-42-99';
  const handoff = 'handoff-desktop';
  const signal = new AbortController().signal;

  function desktop(os: 'windows' | 'macos' = 'windows') {
    const client = new ScriptedClient();
    client.responses.set('check_permissions', GRANTED);
    client.responses.set('attach_desktop', {});
    client.responses.set('await_desktop_task', { state: 'ready' });
    client.responses.set('cancel_desktop_control', {});
    client.responses.set('detach_desktop', {});
    client.responses.set('click', { effect: 'confirmed' });
    const provider = new CuaProvider({
      client,
      attachments: memoryAttachments(),
      version: '1.0.0',
      native: { os, runAction: (_envelope, _signal, dispatch) => dispatch() }
    });
    const spec = {
      resourceId: newEntityId(),
      kind: 'computer' as const,
      providerId: 'keeco-' + os,
      providerVersion: '1.0.0',
      nodeId: 'node-1',
      launchMode: 'attach' as const
    };
    return { client, provider, spec };
  }

  it('offers background and foreground control of an unlocked desktop, without dedicated launches', async () => {
    const { client, provider, spec } = desktop();
    expect(await provider.describe()).toMatchObject({
      providerId: 'keeco-windows',
      platform: { os: 'windows' },
      executionModes: ['background', 'foreground'],
      available: true
    });
    expect(await provider.applications()).toEqual([]);
    await expect(
      provider.open({ ...spec, launchMode: 'isolated', appRef: 'Calculator' }, signal)
    ).rejects.toMatchObject({ code: 'capability_unavailable' });
    client.responses.set('check_permissions', { ...GRANTED, session_available: false });
    expect((await provider.describe()).available).toBe(false);
    expect(client.calls.map(({ tool }) => tool)).toEqual([
      'check_permissions',
      'check_permissions'
    ]);
  });

  it.each(['macos', 'windows'] as const)(
    'keeps realtime across apps on %s and never resumes after user input',
    async (os) => {
      const { client, provider, spec } = desktop(os);
      const { resourceId } = spec;
      const { binding } = await provider.open(spec, signal);
      const agent = { ...envelopeOf(resourceId), binding, fence: 2 };
      const human = { ...agent, initiator: 'human' as const, fence: 1 };
      async function activate(envelope: TrustedExecutionEnvelope, ref: string) {
        client.responses.set('get_desktop_state', {
          elements: [{ element_token: ref, role: ref === handoff ? 'AXButton' : 'AXWindow' }]
        });
        const { observationId, revision } = await provider.observe(
          binding,
          { modes: ['ax'] },
          envelope,
          signal
        );
        if (envelope === agent) expect(client.calls.at(-1)?.args.desktop_mode).toBe('realtime');
        return provider.act(
          { action: { kind: 'activate', target: { targetRef: ref, observationId, revision } } },
          envelope,
          signal
        );
      }
      await activate(human, handoff);
      const commit = provider.prepareRealtime(resourceId, 1)!;
      await provider.clearDesktopControl(resourceId, 2);
      await expect(
        provider.observe(binding, { modes: ['ax'] }, agent, signal)
      ).rejects.toMatchObject({ recovery: 'takeover' });
      await commit(2, agent.runId);
      client.responses.set('get_control_state', { state: 'realtime' });
      expect(await provider.desktopMode(resourceId, 2, agent.runId)).toBe('realtime');
      for (const ref of [window, 'view-window-87-53']) {
        await activate(agent, ref);
        expect(client.calls.at(-1)?.args).toMatchObject({
          element_token: ref,
          desktop_mode: 'realtime',
          fence: 2
        });
      }
      client.responses.set('get_control_state', { state: 'interrupted' });
      expect(await provider.desktopMode(resourceId, 2, agent.runId)).toBe('interrupted');
      const count = client.calls.length;
      await expect(activate(agent, window)).rejects.toMatchObject({
        code: 'permission_required',
        recovery: 'takeover',
        retryable: false
      });
      await expect(activate({ ...agent, fence: 3 }, window)).rejects.toMatchObject({
        recovery: 'takeover'
      });
      expect(client.calls).toHaveLength(count);
      await provider.clearDesktopControl(resourceId, 3);
      expect(client.calls.at(-1)).toEqual({
        tool: 'cancel_desktop_control',
        args: { desktop_id: resourceId, fence: 2 }
      });
      await activate({ ...human, fence: 3 }, window);
      await activate({ ...agent, fence: 4 }, window);
      expect(client.calls.at(-1)?.args.desktop_mode).toBeUndefined();
      client.responses.set('click', { exit: CUA_EXIT_TOOL_ERROR, text: '{"code":"user_active"}' });
      await expect(activate({ ...agent, fence: 4 }, window)).rejects.toMatchObject({
        recovery: 'takeover'
      });
      expect(await provider.desktopMode(resourceId, 4, agent.runId)).toBe('blocked');
      expect(provider.agentDesktopMode(resourceId, agent.runId)).toBe('blocked');
    }
  );
  it.each([
    { scenario: 'prepared only', commitFence: null, fence: 2, sameRun: true, approved: false },
    { scenario: 'skipped fence', commitFence: 3, fence: 3, sameRun: true, approved: false },
    { scenario: 'next fence', commitFence: 2, fence: 2, sameRun: true, approved: true },
    {
      scenario: 'another run after observation',
      commitFence: 2,
      fence: 2,
      sameRun: false,
      approved: false
    }
  ])(
    'limits realtime access to the human handoff and run ($scenario)',
    async ({ commitFence, fence, sameRun, approved }) => {
      const { client, provider, spec } = desktop();
      const { resourceId } = spec;
      const { binding } = await provider.open(spec, signal);
      expect(client.calls.at(-1)).toEqual({
        tool: 'attach_desktop',
        args: { desktop_id: resourceId }
      });
      const agent = { ...envelopeOf(resourceId), binding, fence: 2 };
      const human: TrustedExecutionEnvelope = {
        ...envelopeOf(resourceId),
        binding,
        initiator: 'human',
        runId: newEntityId(),
        fence: 1
      };
      async function observeTarget(envelope: TrustedExecutionEnvelope, targetRef: string) {
        client.responses.set('get_desktop_state', {
          elements: [
            { element_token: targetRef, role: targetRef === window ? 'AXWindow' : 'AXButton' }
          ]
        });
        const { observationId, revision } = await provider.observe(
          binding,
          { modes: ['ax'] },
          envelope,
          signal
        );
        expect(client.calls.at(-1)?.args).toMatchObject({
          desktop_id: resourceId,
          catalog_only: envelope.initiator === 'human'
        });
        return {
          action: { kind: 'activate' as const, target: { targetRef, observationId, revision } }
        };
      }
      await provider.act(await observeTarget(human, window), human, signal);
      expect(provider.prepareRealtime(resourceId, 1)).toBeNull();
      const approve = await observeTarget(human, handoff);
      await expect(provider.act(approve, agent, signal)).rejects.toMatchObject({
        code: 'permission_required'
      });
      expect(client.calls.at(-1)?.tool).toBe('get_desktop_state');
      await provider.act(approve, human, signal);
      expect(client.calls.at(-1)?.args).toMatchObject({
        human: true,
        fence: 1,
        element_token: handoff
      });
      expect(provider.prepareRealtime(resourceId, 2)).toBeNull();
      const commit = provider.prepareRealtime(resourceId, 1);
      expect(commit).toBeTypeOf('function');
      if (commitFence !== null) await commit!(commitFence);
      if (commitFence === 2) {
        expect(provider.prepareRealtime(resourceId, 1)).toBeNull();
        client.responses.set('get_control_state', { state: 'ready' });
        expect(await provider.desktopMode(resourceId, 2)).toBe('ready');
        expect(await provider.desktopMode(resourceId, 3)).toBe('interrupted');
      }
      await observeTarget(agent, 'front-' + window);
      const next = { ...agent, fence, runId: sameRun ? agent.runId : newEntityId() };
      client.responses.set(
        'click',
        approved
          ? { effect: 'possible' }
          : { exit: CUA_EXIT_TOOL_ERROR, text: '{"code":"foreground_required"}' }
      );
      const action = provider.act(await observeTarget(next, 'front-' + window), next, signal);
      if (approved) await expect(action).resolves.toMatchObject({ effect: 'possible' });
      else await expect(action).rejects.toMatchObject({ code: 'permission_required' });
      const click = client.calls.at(-1);
      expect(click).toMatchObject({
        tool: 'click',
        args: { desktop_id: resourceId, human: false, fence, element_token: 'front-' + window }
      });
      expect(click?.args.desktop_mode).toBe(approved ? 'realtime' : undefined);
      expect((await provider.close(binding, 'user_stop')).cleanedUp).toBe(true);
      expect(client.calls.at(-1)).toEqual({
        tool: 'detach_desktop',
        args: { desktop_id: resourceId }
      });
    }
  );
});

describe('WP08 cua provider — open', () => {
  it('launches an isolated app instance (bundle id) and resolves its window', async () => {
    const client = new ScriptedClient();
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    expect(binding.resourceId).toBeTruthy();
    const launch = client.calls.find((call) => call.tool === 'launch_app');
    expect(launch?.args).toEqual({
      bundle_id: 'com.apple.calculator',
      creates_new_application_instance: true
    });
  });

  it('resolves an app-name appRef through the name argument', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', { pid: 99, windows: [] });
    const provider = providerOf(client);
    await provider.open(
      {
        resourceId: newEntityId(),
        kind: 'computer',
        providerId: 'cua',
        providerVersion: '0.34.1',
        nodeId: 'node-1',
        launchMode: 'isolated',
        appRef: 'Calculator'
      },
      new AbortController().signal
    );
    const launch = client.calls.find((call) => call.tool === 'launch_app');
    expect(launch?.args).toEqual({ name: 'Calculator', creates_new_application_instance: true });
  });

  it('desktop scope probes the display instead of launching', async () => {
    const client = new ScriptedClient();
    client.responses.set('get_screen_size', { width: 3008, height: 1692 });
    const provider = providerOf(client);
    await provider.open(
      {
        resourceId: newEntityId(),
        kind: 'computer',
        providerId: 'cua',
        providerVersion: '0.34.1',
        nodeId: 'node-1',
        launchMode: 'isolated'
      },
      new AbortController().signal
    );
    expect(client.calls.some((call) => call.tool === 'get_screen_size')).toBe(true);
    expect(client.calls.some((call) => call.tool === 'launch_app')).toBe(false);
  });

  it('refuses non-computer kinds and attach mode honestly', async () => {
    const client = new ScriptedClient();
    const provider = providerOf(client);
    const browserKind = errorOf(
      provider.open(
        {
          resourceId: newEntityId(),
          kind: 'browser' as 'computer',
          providerId: 'cua',
          providerVersion: '0.34.1',
          nodeId: 'node-1',
          launchMode: 'isolated'
        },
        new AbortController().signal
      )
    );
    expect((await browserKind).code).toBe('capability_unavailable');
    const attach = errorOf(
      provider.open(
        {
          resourceId: newEntityId(),
          kind: 'computer',
          providerId: 'cua',
          providerVersion: '0.34.1',
          nodeId: 'node-1',
          launchMode: 'attach'
        },
        new AbortController().signal
      )
    );
    expect((await attach).code).toBe('capability_unavailable');
  });

  it('maps a TCC-refused launch (exit 75) to permission_required', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', {
      exit: CUA_EXIT_PERMISSIONS_PENDING,
      text: 'accessibility not granted'
    });
    const error = await errorOf(
      providerOf(client).open(
        {
          resourceId: newEntityId(),
          kind: 'computer',
          providerId: 'cua',
          providerVersion: '0.34.1',
          nodeId: 'node-1',
          launchMode: 'isolated',
          appRef: 'com.apple.calculator'
        },
        new AbortController().signal
      )
    );
    expect(error.code).toBe('permission_required');
  });
});

describe('WP08 cua provider — observe', () => {
  it('returns rebased ax nodes and a self-consistent image transform from one snapshot', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', {
      pid: 4242,
      windows: [{ window_id: 77 }]
    });
    client.responses.set('get_window_state', WINDOW_STATE);
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const observation = await provider.observe(
      binding,
      { modes: ['ax', 'image'] },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    const state = client.calls.find((call) => call.tool === 'get_window_state');
    expect(state?.args['pid']).toBe(4242);
    expect(state?.args['window_id']).toBe(77);
    expect(state?.args['max_elements']).toBeTruthy();
    expect(state?.args['max_image_dimension']).toBeTruthy();
    expect(state?.args['screenshot_out_file']).toBeTruthy();

    const ax = observation.parts.find((part) => part.mode === 'ax');
    expect(ax).toBeTruthy();
    if (ax?.mode !== 'ax') return;
    // Global screen frames rebased by window_bounds {x:100,y:50}.
    const button = ax.nodes.find((node) => node['ref'] === '^sabcd1234:1');
    expect(button?.['box']).toEqual({ x: 20, y: 40, width: 60, height: 24 });
    expect(button?.['label']).toBe('Compute');
    expect(button?.['supportedActions']).toEqual(['click', 'set_value']);
    const field = ax.nodes.find((node) => node['ref'] === '^sabcd1234:2');
    expect(field?.['valuePreview']).toBe('42');
    expect(field?.['parentRef']).toBe('^sabcd1234:1');

    const image = observation.parts.find((part) => part.mode === 'image');
    expect(image).toBeTruthy();
    if (image?.mode !== 'image') return;
    // Self-consistent scale: captured PNG px per logical px from ONE snapshot.
    expect(image.transform.scale).toBeCloseTo(1600 / 800, 10);
    expect(image.transform.logicalWidth).toBe(800);
    expect(image.transform.logicalHeight).toBe(500);
    expect(image.transform.capturedWidthPx).toBe(1600);
    expect(image.frameRef).toBe('f1');
    expect(image.mimeType).toBe('image/png');
  });

  it('bounds the AX result and rebases secondary-display coordinates before publication', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', { pid: 4242, windows: [{ window_id: 77 }] });
    const snapshot = structuredClone(WINDOW_STATE);
    snapshot.structuredContent.window_bounds.x -= 1000;
    for (const row of snapshot.structuredContent.elements) row.frame.x -= 1000;
    client.responses.set('get_window_state', snapshot);
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const result = await provider.observe(
      binding,
      { modes: ['ax'], textBudgetBytes: 256 },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    expect(result).toMatchObject({
      truncated: true,
      parts: [{ mode: 'ax', nodes: [{ box: { x: 20, y: 40 } }] }]
    });
  });

  it('dom mode is refused (native surfaces have no dom)', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', { pid: 1, windows: [{ window_id: 2 }] });
    client.responses.set('get_window_state', WINDOW_STATE);
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const error = await errorOf(
      provider.observe(
        binding,
        { modes: ['dom'] as unknown as 'ax'[] },
        envelopeOf(binding.resourceId),
        new AbortController().signal
      )
    );
    expect(error.code).toBe('capability_unavailable');
  });

  it('an oversized capture is a precise result_too_large refusal, not a dropped part', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', { pid: 4242, windows: [{ window_id: 77 }] });
    client.responses.set('get_window_state', WINDOW_STATE);
    // Valid PNG header + payload past the 768 KiB image-part ceiling.
    client.stagedFile = Buffer.concat([
      pngBytes(6000, 4000),
      Buffer.alloc(OBSERVATION_IMAGE_MAX_BYTES)
    ]);
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const error = await errorOf(
      provider.observe(
        binding,
        { modes: ['image'] },
        envelopeOf(binding.resourceId),
        new AbortController().signal
      )
    );
    expect(error.code).toBe('result_too_large');
  });

  it('desktop-scope ax observation lists apps and windows (no-TCC discovery shape)', async () => {
    const client = new ScriptedClient();
    client.responses.set('get_screen_size', { width: 3008, height: 1692 });
    client.responses.set('get_accessibility_tree', {
      apps: [{ name: 'Calculator' }, { name: 'Finder' }],
      windows: [
        { window_id: 77, pid: 4242, title: 'Calculator', bounds: { x: 0, y: 0, w: 800, h: 500 } }
      ]
    });
    const provider = providerOf(client);
    const spec = {
      resourceId: newEntityId(),
      kind: 'computer' as const,
      providerId: 'cua',
      providerVersion: '0.34.1',
      nodeId: 'node-1',
      launchMode: 'isolated' as const
    };
    const binding = (await provider.open(spec, new AbortController().signal)).binding;
    const observation = await provider.observe(
      binding,
      { modes: ['ax'] },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    expect(client.calls.some((call) => call.tool === 'get_accessibility_tree')).toBe(true);
    const ax = observation.parts.find((part) => part.mode === 'ax');
    if (ax?.mode !== 'ax') throw new Error('expected an ax part');
    const refs = ax.nodes.map((node) => node['ref']);
    expect(refs).toContain('app:Calculator');
    expect(refs).toContain('win:4242:77');
  });
});

describe('WP08 cua provider — act mapping and target discipline', () => {
  async function sessionWithSnapshot() {
    const client = new ScriptedClient();
    client.responses.set('launch_app', { pid: 4242, windows: [{ window_id: 77 }] });
    client.responses.set('get_window_state', WINDOW_STATE);
    for (const tool of ['click', 'set_value', 'type_text', 'scroll', 'hotkey', 'press_key', 'drag'])
      client.responses.set(tool, { effect: 'confirmed' });
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const observation = await provider.observe(
      binding,
      { modes: ['ax', 'image'] },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    return { client, provider, binding, observation };
  }

  it('activate maps to a token click and kills the registry afterwards', async () => {
    const { client, provider, binding, observation } = await sessionWithSnapshot();
    await provider.act(
      {
        action: {
          kind: 'activate',
          target: {
            observationId: observation.observationId,
            targetRef: '^sabcd1234:1',
            revision: observation.revision
          }
        }
      },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    const click = client.calls.find((call) => call.tool === 'click');
    expect(click?.args['element_token']).toBe('^sabcd1234:1');
    expect(click?.args['pid']).toBe(4242);
    // One action per observation: the registry died with it.
    const stale = await errorOf(
      provider.act(
        {
          action: {
            kind: 'activate',
            target: {
              observationId: observation.observationId,
              targetRef: '^sabcd1234:1',
              revision: observation.revision
            }
          }
        },
        envelopeOf(binding.resourceId),
        new AbortController().signal
      )
    );
    expect(['target_changed', 'observation_stale']).toContain(stale.code);
  });

  it('set_text replace → set_value, append → type_text', async () => {
    const { client, provider, binding, observation } = await sessionWithSnapshot();
    const target = {
      observationId: observation.observationId,
      targetRef: '^sabcd1234:2',
      revision: observation.revision
    };
    await provider.act(
      { action: { kind: 'set_text', target, text: '7', mode: 'replace' } },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    // Re-observe: the previous action cleared the registry.
    const second = await provider.observe(
      binding,
      { modes: ['ax'] },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    await provider.act(
      {
        action: {
          kind: 'set_text',
          target: {
            observationId: second.observationId,
            targetRef: '^sabcd1234:2',
            revision: second.revision
          },
          text: '7',
          mode: 'append'
        }
      },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    const setValue = client.calls.find((call) => call.tool === 'set_value');
    expect(setValue?.args['value']).toBe('7');
    const typeText = client.calls.filter((call) => call.tool === 'type_text').pop();
    expect(typeText?.args['text']).toBe('7');
  });

  it('multi-value select is refused capability_unavailable (no silent first pick)', async () => {
    const { provider, binding, observation } = await sessionWithSnapshot();
    const error = await errorOf(
      provider.act(
        {
          action: {
            kind: 'select',
            target: {
              observationId: observation.observationId,
              targetRef: '^sabcd1234:1',
              revision: observation.revision
            },
            values: ['a', 'b']
          }
        },
        envelopeOf(binding.resourceId),
        new AbortController().signal
      )
    );
    expect(error.code).toBe('capability_unavailable');
  });

  it('scroll converts logical-pixel deltas to notches with a direction', async () => {
    const { client, provider, binding, observation } = await sessionWithSnapshot();
    await provider.act(
      {
        action: {
          kind: 'scroll',
          target: {
            observationId: observation.observationId,
            targetRef: '^sabcd1234:1',
            revision: observation.revision
          },
          axis: 'y',
          delta: -120
        }
      },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    const scroll = client.calls.find((call) => call.tool === 'scroll');
    expect(scroll?.args['direction']).toBe('up');
    expect(scroll?.args['amount']).toBe(3);
  });

  it('canvas wheel targets the exact captured window and rejects a stale frame', async () => {
    const { client, provider, binding, observation } = await sessionWithSnapshot();
    const image = observation.parts.find((p) => p.mode === 'image');
    if (image?.mode !== 'image') throw Error('image missing');
    const action = {
      kind: 'scroll' as const,
      target: {
        observationId: observation.observationId,
        targetRef: observation.targetRef,
        revision: observation.revision
      },
      axis: 'y' as const,
      delta: 120,
      at: {
        frameRef: image.frameRef,
        transformRevision: image.transform.transformRevision,
        x: 400,
        y: 250
      }
    };
    await provider.act({ action }, envelopeOf(binding.resourceId), new AbortController().signal);
    expect(client.calls.find((c) => c.tool === 'scroll')?.args).toMatchObject({
      target: { kind: 'window', pid: 4242, window_id: 77 },
      x: 800,
      y: 500,
      direction: 'down',
      amount: 3
    });
    expect(
      await errorOf(
        provider.act({ action }, envelopeOf(binding.resourceId), new AbortController().signal)
      )
    ).toMatchObject({ code: 'observation_stale' });
    expect(client.calls.filter((c) => c.tool === 'scroll')).toHaveLength(1);
  });

  it('key chords map to driver hotkeys with normalized modifiers', async () => {
    const { client, provider, binding, observation } = await sessionWithSnapshot();
    await provider.act(
      {
        action: {
          kind: 'key',
          target: {
            observationId: observation.observationId,
            targetRef: 'win:4242:77',
            revision: observation.revision
          },
          keys: ['Ctrl+A', 'return']
        }
      },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    const hotkey = client.calls.find((call) => call.tool === 'hotkey');
    expect(hotkey?.args['keys']).toEqual(['ctrl', 'a']);
    const press = client.calls.find((call) => call.tool === 'press_key');
    expect(press?.args['key']).toBe('return');
  });

  it('browser key names map to native Return, arrows and deletion', async () => {
    const { client, provider, binding, observation } = await sessionWithSnapshot();
    await provider.act(
      {
        action: {
          kind: 'key',
          target: {
            observationId: observation.observationId,
            targetRef: observation.targetRef,
            revision: observation.revision
          },
          keys: ['Enter', 'ArrowLeft', 'Backspace', 'Delete']
        }
      },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    expect(client.calls.filter((c) => c.tool === 'press_key').map((c) => c.args.key)).toEqual([
      'return',
      'left',
      'delete'
    ]);
    expect(client.calls.find((c) => c.tool === 'hotkey')?.args.keys).toEqual(['fn', 'delete']);
  });

  it('pointer converts logical px to capture px with the atomic capture_id', async () => {
    const { client, provider, binding, observation } = await sessionWithSnapshot();
    const image = observation.parts.find((part) => part.mode === 'image');
    if (image?.mode !== 'image') throw new Error('expected an image part');
    await provider.act(
      {
        action: {
          kind: 'pointer',
          target: {
            observationId: observation.observationId,
            targetRef: observation.targetRef,
            revision: observation.revision
          },
          frameRef: image.frameRef,
          transformRevision: image.transform.transformRevision,
          x: 400,
          y: 250,
          action: 'click'
        }
      },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    const click = client.calls.find((call) => call.tool === 'click');
    // scale = 1600/800 = 2 → logical (400,250) lands at capture px (800,500).
    expect(click?.args['x']).toBe(800);
    expect(click?.args['y']).toBe(500);
    expect(click?.args['target']).toEqual({ kind: 'window', pid: 4242, window_id: 77 });
    expect(click?.args['capture_id']).toBe('cap-1');
    expect(click?.args['count']).toBe(1);
  });

  it('a pixel action after the surface moved is observation_stale', async () => {
    const { provider, binding, observation } = await sessionWithSnapshot();
    const image = observation.parts.find((part) => part.mode === 'image');
    if (image?.mode !== 'image') throw new Error('expected an image part');
    // Any act bumps the surface revision — the old frame must die with it.
    await provider.act(
      {
        action: {
          kind: 'activate',
          target: {
            observationId: observation.observationId,
            targetRef: '^sabcd1234:1',
            revision: observation.revision
          }
        }
      },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    const error = await errorOf(
      provider.act(
        {
          action: {
            kind: 'pointer',
            target: {
              observationId: observation.observationId,
              targetRef: observation.targetRef,
              revision: observation.revision
            },
            frameRef: image.frameRef,
            transformRevision: image.transform.transformRevision,
            x: 10,
            y: 10,
            action: 'click'
          }
        },
        envelopeOf(binding.resourceId),
        new AbortController().signal
      )
    );
    expect(['observation_stale', 'target_changed']).toContain(error.code);
  });

  it('an unknown observationId is refused target_changed (never a guess)', async () => {
    const { provider, binding, observation } = await sessionWithSnapshot();
    const error = await errorOf(
      provider.act(
        {
          action: {
            kind: 'activate',
            target: {
              observationId: newEntityId(),
              targetRef: observation.parts[0]?.mode === 'ax' ? '^sabcd1234:1' : 'x',
              revision: observation.revision
            }
          }
        },
        envelopeOf(binding.resourceId),
        new AbortController().signal
      )
    );
    expect(error.code).toBe('target_changed');
  });

  it('a tool error (exit 1) surfaces with its message, not a transport mask', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', { pid: 4242, windows: [{ window_id: 77 }] });
    client.responses.set('get_window_state', WINDOW_STATE);
    client.responses.set('click', { exit: CUA_EXIT_TOOL_ERROR, text: 'element vanished' });
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const observation = await provider.observe(
      binding,
      { modes: ['ax'] },
      envelopeOf(binding.resourceId),
      new AbortController().signal
    );
    const error = await errorOf(
      provider.act(
        {
          action: {
            kind: 'activate',
            target: {
              observationId: observation.observationId,
              targetRef: '^sabcd1234:1',
              revision: observation.revision
            }
          }
        },
        envelopeOf(binding.resourceId),
        new AbortController().signal
      )
    );
    expect(error.code).toBe('target_changed');
    expect(error.message).toContain('element vanished');
  });
});

describe('WP08 cua provider — close and disposal', () => {
  it('close kills the app it launched and reports honest leftovers', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', { pid: 4242, windows: [{ window_id: 77 }] });
    client.responses.set('kill_app', { ok: true });
    client.responses.set('end_session', { ok: true });
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const receipt = await provider.close(binding, 'user_stop');
    expect(receipt.cleanedUp).toBe(true);
    expect(client.calls.some((call) => call.tool === 'kill_app')).toBe(true);
    expect(client.calls.some((call) => call.tool === 'end_session')).toBe(false);
  });

  it('a refused kill surfaces as a leftover, never a fake success', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', { pid: 4242, windows: [{ window_id: 77 }] });
    client.responses.set('kill_app', { exit: CUA_EXIT_TOOL_ERROR, text: 'not permitted' });
    client.responses.set('end_session', { ok: true });
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const receipt = await provider.close(binding, 'user_stop');
    expect(receipt.cleanedUp).toBe(false);
    expect(receipt.leftovers[0]?.kind).toBe('process');
    expect(receipt.leftovers[0]?.ref).toBe('pid:4242');
  });

  it('dispose (host shutdown) clears every session — the §21 orphan rule', async () => {
    const client = new ScriptedClient();
    client.responses.set('launch_app', { pid: 4242, windows: [{ window_id: 77 }] });
    client.responses.set('kill_app', { ok: true });
    client.responses.set('end_session', { ok: true });
    const provider = providerOf(client);
    await openAppSession(client, provider);
    expect(provider.sessionCount()).toBe(1);
    const disposal = await provider.dispose();
    expect(disposal.disposed).toBe(1);
    expect(disposal.leftovers).toBe(0);
    expect(provider.sessionCount()).toBe(0);
  });
});

describe('native live preview grounding', () => {
  it('retries a missing native frame before any input, without replaying actions', async () => {
    const client = new ScriptedClient();
    client.responses.set('get_window_state', WINDOW_STATE);
    const call = client.call.bind(client);
    let attempts = 0;
    client.call = async (tool, args) => {
      if (tool === 'get_window_state' && ++attempts === 1)
        return {
          ok: false,
          kind: 'tool_error',
          message: 'No content produced (neither AX tree nor screenshot succeeded)'
        };
      return call(tool, args);
    };
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const observation = await provider.observe(
      binding,
      { modes: ['image'] },
      envelopeOf(binding.resourceId),
      AbortSignal.timeout(1000)
    );
    expect(attempts).toBe(2);
    expect(observation.parts[0]?.mode).toBe('image');
    expect(
      client.calls.some((entry) => ['click', 'type_text', 'hotkey'].includes(entry.tool))
    ).toBe(false);
  });

  it('keeps one geometry epoch when display capture omits redundant window bounds', async () => {
    const client = new ScriptedClient();
    client.responses.set('get_window_state', WINDOW_STATE);
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const envelope = envelopeOf(binding.resourceId);
    const first = (await provider.captureLive(binding, envelope))!;
    const { window_bounds: _bounds, ...pixelsOnly } = WINDOW_STATE.structuredContent;
    client.responses.set('get_window_state', { structuredContent: pixelsOnly });
    const preview = (await provider.captureLive(binding, envelope))!;
    expect(preview.transform).toEqual(first.transform);
    client.responses.set('get_window_state', WINDOW_STATE);
    const action = {
      kind: 'pointer' as const,
      frameRef: preview.frameRef,
      transformRevision: preview.transform.transformRevision,
      x: 20,
      y: 30,
      action: 'click' as const,
      target: { observationId: newEntityId(), targetRef: 'dom:any', revision: 1 }
    };
    await expect(provider.prepareHumanAction(action, envelope)).resolves.toMatchObject({
      kind: 'pointer'
    });
    client.stagedFile = pngBytes(1200, 1000);
    const resized = (await provider.captureLive(binding, envelope))!;
    expect(resized.transform.transformRevision).toBeGreaterThan(first.transform.transformRevision);
    expect((await errorOf(provider.prepareHumanAction(action, envelope))).code).toBe(
      'observation_stale'
    );
  });

  it('does not invalidate AX tokens or change geometry epochs on repeated previews', async () => {
    const client = new ScriptedClient();
    client.responses.set('get_window_state', WINDOW_STATE);
    client.responses.set('click', { effect: 'confirmed' });
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const envelope = envelopeOf(binding.resourceId);
    const observation = await provider.observe(
      binding,
      { modes: ['ax', 'image'] },
      envelope,
      AbortSignal.timeout(1000)
    );
    const first = observation.parts.find((part) => part.mode === 'image')!;
    const preview = await provider.captureLive(binding, envelope);
    expect(client.calls.at(-1)?.args).toMatchObject({
      include_accessibility_tree: false,
      display_only: true
    });
    expect(preview?.frameRef).not.toBe(first.frameRef);
    expect(preview?.transform.transformRevision).toBe(first.transform.transformRevision);
    expect(provider.observationRevision(binding.resourceId)).toBe(observation.revision);
    await provider.act(
      {
        action: {
          kind: 'activate',
          target: {
            observationId: observation.observationId,
            revision: observation.revision,
            targetRef: '^sabcd1234:1'
          }
        }
      },
      envelope,
      AbortSignal.timeout(1000)
    );
    expect(client.calls.at(-1)?.args).toMatchObject({ delivery_mode: 'background', window_id: 77 });
  });

  it('re-grounds human preview clicks and refuses them if geometry changed', async () => {
    const client = new ScriptedClient();
    client.responses.set('get_window_state', WINDOW_STATE);
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const envelope = envelopeOf(binding.resourceId);
    const preview = (await provider.captureLive(binding, envelope))!;
    const action = {
      kind: 'pointer' as const,
      frameRef: preview.frameRef,
      transformRevision: preview.transform.transformRevision,
      x: 20,
      y: 30,
      action: 'click' as const,
      target: { observationId: newEntityId(), targetRef: 'dom:any', revision: 1 }
    };
    client.responses.set('bring_to_front', { activated: true });
    // Moving between Spaces translates the window without changing local pixels.
    client.responses.set('get_window_state', {
      structuredContent: {
        ...WINDOW_STATE.structuredContent,
        window_bounds: { x: 900, y: 400, width: 800, height: 500 }
      }
    });
    const prepared = await provider.prepareHumanAction(action, envelope);
    expect(prepared.target.observationId).not.toBe(action.target.observationId);
    expect('frameRef' in prepared && prepared.frameRef).not.toBe(action.frameRef);
    client.stagedFile = pngBytes(800, 1000);
    expect((await errorOf(provider.prepareHumanAction(action, envelope))).code).toBe(
      'observation_stale'
    );
  });

  it('preserves native static display text without making it an actionable target', async () => {
    const client = new ScriptedClient();
    client.responses.set('get_window_state', {
      structuredContent: {
        ...WINDOW_STATE.structuredContent,
        tree_markdown: '- AXStaticText = "73"'
      }
    });
    const provider = providerOf(client);
    const { binding } = await openAppSession(client, provider);
    const envelope = envelopeOf(binding.resourceId);
    const observation = await provider.observe(
      binding,
      { modes: ['ax'] },
      envelope,
      AbortSignal.timeout(1000)
    );
    const ax = observation.parts.find((part) => part.mode === 'ax')!;
    const value = ax.nodes.find((node) => node.valuePreview === '73')!;
    expect(value.supportedActions).toEqual([]);
    expect(
      (
        await errorOf(
          provider.act(
            {
              action: {
                kind: 'activate',
                target: {
                  observationId: observation.observationId,
                  revision: observation.revision,
                  targetRef: value.ref
                }
              }
            },
            envelope,
            AbortSignal.timeout(1000)
          )
        )
      ).code
    ).toBe('target_changed');
  });
});

it('lists each launchable app once even when the driver reports installed and running entries', async () => {
  const client = new ScriptedClient();
  client.responses.set('list_apps', {
    apps: [
      { bundle_id: 'com.apple.calculator', name: 'Calculator', running: false },
      { bundle_id: 'com.apple.calculator', name: 'Calculator', running: true },
      { name: 'Missing identity' }
    ]
  });
  expect(await providerOf(client).applications()).toEqual([
    { appRef: 'com.apple.calculator', name: 'Calculator' }
  ]);
});
