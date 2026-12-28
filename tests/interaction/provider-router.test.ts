import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type {
  ActionReceipt,
  CloseReceipt,
  Observation,
  ProviderCapabilities,
  ResourceBinding,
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
import { ProviderRouter } from '@keeco/browser-use';

/**
 * WP11 remote-provider slice: the ProviderRouter seam. The local driver and
 * remote-node providers multiplex under one BrowserDriverProvider — routing
 * by the alias identities already carry (spec.providerId at open,
 * binding.providerId after), with no fallback for unknown aliases.
 */

function caps(providerId: string, available = true): ProviderCapabilities {
  return {
    protocolVersion: { major: 1, minor: 0 },
    providerId,
    providerVersion: '1.0.0',
    surfaceKinds: ['web'],
    observationModes: ['dom'],
    actions: ['activate'],
    executionModes: ['foreground'],
    backgroundActions: [],
    viewTransports: ['none'],
    fileTransfer: { download: false, upload: false },
    inputModalities: ['mouse', 'keyboard'],
    platform: { os: 'other', arch: 'other' },
    permissionStates: [],
    available,
    ...(available ? {} : { availabilityReason: `${providerId} unavailable for test` })
  };
}

class RecordingProvider implements BrowserDriverProvider {
  readonly opened: TrustedResourceSpec[] = [];
  readonly closed: Array<{ binding: ResourceBinding; reason: string }> = [];
  readonly noted: string[] = [];

  constructor(
    readonly alias: string,
    readonly available = true
  ) {}

  async describe(): Promise<ProviderCapabilities> {
    return caps(this.alias, this.available);
  }

  registeredAttachRefs(): string[] {
    return this.alias === 'local-driver' ? ['local-attach'] : [];
  }

  sessionCount(): number {
    return this.alias === 'local-driver' ? 1 : 0;
  }

  async open(spec: TrustedResourceSpec, _signal: AbortSignal): Promise<ResourceBindingOpen> {
    if (spec.providerId !== this.alias)
      throw new Error(`capability_unavailable: this provider serves ${this.alias}`);
    this.opened.push(spec);
    return {
      binding: bindingOf(spec),
      handleRef: `${this.alias}-handle`
    };
  }

  async observe(
    binding: ResourceBinding,
    _request: ObserveRequest,
    _envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<Observation> {
    return {
      observationId: newEntityId(),
      ...binding,
      capturedAt: new Date().toISOString(),
      revision: 1,
      targetRef: 'frame:1',
      parts: [
        {
          mode: 'dom',
          frameRef: 'frame:1',
          nodes: [
            {
              ref: 'n1',
              role: 'text',
              name: `observed-by-${binding.providerId}`,
              actionable: false
            }
          ],
          truncated: false
        }
      ],
      truncated: false
    };
  }

  async act(
    _validated: ValidatedAction,
    envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<ActionReceipt> {
    return {
      operationId: envelope.operationId,
      execution: 'completed',
      effect: 'none',
      verification: 'not_checked',
      attachmentIds: []
    };
  }

  async wait(
    _binding: ResourceBinding,
    _request: WaitRequest,
    _envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<WaitResult> {
    return { condition: _request.condition, outcome: 'met' };
  }

  async navigate(
    binding: ResourceBinding,
    url: string
  ): Promise<{ url: string; revision: number }> {
    return { url: `${url}#by-${binding.providerId}`, revision: 1 };
  }

  async tabs(): Promise<Array<{ targetRef: string; url: string; title: string }>> {
    return [];
  }

  async read(): Promise<{ text: string; truncated: boolean; revision: number }> {
    return { text: '', truncated: false, revision: 1 };
  }

  async collectDeliveries(): Promise<DownloadOutcome[]> {
    return [];
  }

  async uploadFromAttachment(): Promise<void | never> {
    return undefined;
  }

  async diagnostics(): Promise<{ console: unknown[]; network: unknown[] }> {
    return { console: [], network: [] };
  }

  async close(binding: ResourceBinding, reason: CloseReceipt['reason']): Promise<CloseReceipt> {
    this.closed.push({ binding, reason });
    return {
      resourceId: binding.resourceId,
      activationId: binding.activationId,
      reason,
      cleanedUp: true,
      leftovers: []
    };
  }

  noteBinding(resourceId: string): void {
    this.noted.push(resourceId);
  }

  surfaceRevision(): number | null {
    return this.alias === 'local-driver' ? 7 : null;
  }
}

function bindingOf(spec: TrustedResourceSpec): ResourceBinding {
  return {
    resourceId: spec.resourceId,
    activationId: newEntityId(),
    generation: 1,
    nodeId: spec.nodeId,
    providerId: spec.providerId,
    providerVersion: spec.providerVersion
  };
}

function specOf(providerId: string): TrustedResourceSpec {
  return {
    resourceId: newEntityId(),
    kind: 'browser',
    providerId,
    providerVersion: '1.0.0',
    nodeId: newEntityId(),
    launchMode: 'isolated'
  };
}

function routerOf(): {
  router: ProviderRouter;
  local: RecordingProvider;
  remote: RecordingProvider;
  remoteNodeId: string;
} {
  const local = new RecordingProvider('local-driver');
  const remote = new RecordingProvider('remote-a');
  const remoteNodeId = newEntityId();
  const router = new ProviderRouter({ default: local, defaultAlias: 'local-driver' });
  const registered = router.registerRemote({
    alias: 'remote-a',
    nodeId: remoteNodeId,
    provider: remote
  });
  expect(registered).toEqual({ status: 'registered' });
  return { router, local, remote, remoteNodeId };
}

describe('ProviderRouter (WP11 remote-provider slice)', () => {
  it('routes open() by spec alias and remembers the owner for binding-free calls', async () => {
    const { router, local, remote } = routerOf();
    const remoteSpec = specOf('remote-a');
    const localSpec = specOf('local-driver');

    await router.open(remoteSpec, new AbortController().signal);
    await router.open(localSpec, new AbortController().signal);
    expect(remote.opened.map((spec) => spec.providerId)).toEqual(['remote-a']);
    expect(local.opened.map((spec) => spec.providerId)).toEqual(['local-driver']);

    // noteBinding (resourceId-only) routes through the open-time owners map.
    router.noteBinding(remoteSpec.resourceId, { activationId: newEntityId(), generation: 1 });
    router.noteBinding(localSpec.resourceId, { activationId: newEntityId(), generation: 1 });
    expect(remote.noted).toEqual([remoteSpec.resourceId]);
    expect(local.noted).toEqual([localSpec.resourceId]);
    expect(router.surfaceRevision(remoteSpec.resourceId)).toBeNull();
    expect(router.surfaceRevision(localSpec.resourceId)).toBe(7);
  });

  it('routes every binding-carrying call by binding.providerId', async () => {
    const { router, local, remote } = routerOf();
    const opened = await router.open(specOf('remote-a'), new AbortController().signal);
    const observation = await router.observe(
      opened.binding,
      { modes: ['dom'] },
      envelopeFor(opened.binding),
      new AbortController().signal
    );
    expect(observation.parts).toMatchObject([
      { mode: 'dom', nodes: [{ name: 'observed-by-remote-a' }] }
    ]);
    const navigation = await router.navigate(opened.binding, 'https://example.test/');
    expect(navigation.url).toBe('https://example.test/#by-remote-a');
    await router.close(opened.binding, 'user_stop');
    expect(remote.closed).toHaveLength(1);
    expect(local.closed).toHaveLength(0);
  });

  it('refuses an unknown alias instead of falling back to the default', async () => {
    const { router, local } = routerOf();
    await expect(router.open(specOf('ghost'), new AbortController().signal)).rejects.toThrow(
      /提供方别名 ghost 未在此主机注册/
    );
    // resolve/describeOf answer null so the service can refuse pre-provision.
    expect(router.resolve('ghost')).toBeNull();
    await expect(router.describeOf('ghost')).resolves.toBeNull();
    expect(local.opened).toHaveLength(0);
  });

  it('refuses duplicate aliases (local collision and second node); same node is idempotent', () => {
    const { router, remote, remoteNodeId } = routerOf();
    expect(
      router.registerRemote({
        alias: 'local-driver',
        nodeId: newEntityId(),
        provider: new RecordingProvider('x')
      })
    ).toEqual({ status: 'refused', reason: expect.stringContaining('local provider') });
    expect(
      router.registerRemote({
        alias: 'remote-a',
        nodeId: newEntityId(),
        provider: new RecordingProvider('y')
      })
    ).toEqual({ status: 'refused', reason: expect.stringContaining('already serves node') });
    // The same node re-publishing is idempotent (capabilities refresh).
    expect(
      router.registerRemote({ alias: 'remote-a', nodeId: remoteNodeId, provider: remote })
    ).toEqual({ status: 'registered' });
  });

  it('describe() answers the default; describeOf routes; attach refs union', async () => {
    const { router } = routerOf();
    await expect(router.describe()).resolves.toMatchObject({ providerId: 'local-driver' });
    await expect(router.describeOf('remote-a')).resolves.toMatchObject({ providerId: 'remote-a' });
    await expect(router.describeOf(undefined)).resolves.toMatchObject({
      providerId: 'local-driver'
    });
    expect(router.registeredAttachRefs()).toEqual(['local-attach']);
    expect(router.sessionCount()).toBe(1);
  });
});

function envelopeFor(binding: ResourceBinding): TrustedExecutionEnvelope {
  return {
    invocationId: newEntityId(),
    operationId: newEntityId(),
    subjectId: newEntityId(),
    runId: newEntityId(),
    binding,
    leaseId: newEntityId(),
    fence: 1,
    argsDigest: 'a'.repeat(64),
    policyRevision: 'test',
    deadline: new Date(Date.now() + 60_000).toISOString(),
    grantRef: 'test-grant'
  };
}
