import { describe, expect, it } from 'vitest';
import {
  ChannelError,
  ChannelRateLimitError,
  ChannelRegistry,
  InMemoryOutboundStore,
  InboundService,
  OutboundRunCompletion,
  OutboundService,
  RunCompletionReconciler,
  InMemoryRunCompletionRouteStore,
  stableChannelId,
  unwiredChannelIdentities,
  unwiredConversationStarter,
  type ChannelAdmissionLimiter,
  type ChannelIdentityResolver,
  type ConversationStarter,
  type InboundMessage,
  type RunLaunchRequest,
  type RunOutcome
} from '@keeco/channels';

/**
 * P15 batch 3 contract: channel registry seam + inbound admission pipeline
 * (legacy messaging/service/channel.go + inbound.go). Pure service-level
 * tests with spy ports; HTTP wiring lives in tests/api-channels.test.ts.
 */

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    provider: 'feishu',
    accountId: 'acc-1',
    providerTenantId: 'pt-1',
    providerEventId: 'evt-1',
    providerConversation: 'conv-1',
    providerUserId: 'pu-1',
    text: '  你好  ',
    ...overrides
  };
}

function spies() {
  const calls: string[] = [];
  const identities: ChannelIdentityResolver = {
    resolveActor: () => {
      calls.push('resolve');
      return Promise.resolve({ tenantId: 't1', userId: 'u1' });
    }
  };
  const conversations: ConversationStarter = {
    startConversation: (request) => {
      calls.push(`start:${request.commandId}`);
      return Promise.resolve({
        sessionId: request.sessionId,
        conversationId: `run-${request.commandId.slice(-8)}`,
        created: true
      });
    }
  };
  return { calls, identities, conversations };
}

function makeService(
  overrides: {
    identities?: ChannelIdentityResolver;
    conversations?: ConversationStarter;
    launcher?: { launch: () => Promise<void> } | null;
    limiter?: ChannelAdmissionLimiter | null;
    statusNotice?: boolean;
    onWarn?: (message: string, context: Record<string, string>) => void;
  } = {}
) {
  const { calls, identities, conversations } = spies();
  const outboundStore = new InMemoryOutboundStore();
  const outbound = new OutboundService(outboundStore, {
    seal: (plaintext) => Promise.resolve(plaintext.toString('base64url')),
    open: (ciphertext) => Promise.resolve(Buffer.from(ciphertext, 'base64url'))
  });
  const completion = new OutboundRunCompletion(outbound);
  const routeStore = new InMemoryRunCompletionRouteStore();
  const routes = new RunCompletionReconciler(
    routeStore,
    { outcome: (): Promise<RunOutcome> => Promise.reject(new Error('unused')) },
    completion
  );
  const launchCalls: RunLaunchRequest[] = [];
  const launcher = {
    launch: (request: RunLaunchRequest) => {
      calls.push('launch');
      launchCalls.push(request);
      return Promise.resolve();
    }
  };
  const service = new InboundService({
    identities: overrides.identities ?? identities,
    conversations: overrides.conversations ?? conversations,
    launcher: overrides.launcher === undefined ? launcher : overrides.launcher,
    completion,
    routes,
    outbound,
    statusNotice: overrides.statusNotice ?? true,
    admissionLimiter: overrides.limiter ?? null,
    ...(overrides.onWarn ? { onWarn: overrides.onWarn } : {})
  });
  return { service, calls, launchCalls, outboundStore, routeStore };
}

describe('channel registry', () => {
  it('rejects invalid, empty and duplicate adapters', () => {
    expect(
      () =>
        new ChannelRegistry([
          { provider: 'invalid/provider', sender: { send: () => Promise.resolve() } }
        ])
    ).toThrowError(ChannelError);
    expect(() => new ChannelRegistry([{ provider: 'feishu' }])).toThrowError(ChannelError);
    const sender = { send: () => Promise.resolve() };
    expect(
      () =>
        new ChannelRegistry([
          { provider: 'feishu', sender },
          { provider: 'feishu', sender }
        ])
    ).toThrowError(ChannelError);
  });

  it('exposes decoders, verifiers and a defensive sender copy', () => {
    const decoder = { decode: () => Promise.resolve({ ignored: 'x' }) };
    const verifier = {
      decode: () => Promise.resolve({ ignored: 'x' }),
      verify: () => Promise.resolve({ echo: 'e', ok: true })
    };
    const sender = { send: () => Promise.resolve() };
    const registry = new ChannelRegistry([
      { provider: 'feishu', decoder: verifier, sender },
      { provider: 'wecom', decoder }
    ]);
    expect(registry.decoder('feishu')).toBe(verifier);
    expect(registry.verifier('feishu')).toBe(verifier);
    expect(registry.decoder('wecom')).toBe(decoder);
    expect(registry.verifier('wecom')).toBeNull();
    expect(registry.decoder('telegram')).toBeNull();
    const senders = registry.senders();
    expect(senders.get('feishu')).toBe(sender);
    expect(senders.has('wecom')).toBe(false);
    senders.delete('feishu');
    expect(registry.senders().has('feishu')).toBe(true);
  });
});

describe('inbound admission', () => {
  it('requires identity and conversation ports; launcher requires completion+routes', () => {
    expect(
      () =>
        new InboundService({
          identities: null as never,
          conversations: unwiredConversationStarter,
          launcher: null,
          completion: null,
          routes: null,
          outbound: null,
          statusNotice: false,
          admissionLimiter: null
        })
    ).toThrowError(ChannelError);
    const outbound = new OutboundService(new InMemoryOutboundStore(), {
      seal: () => Promise.resolve('x'),
      open: () => Promise.resolve(Buffer.from('x'))
    });
    expect(
      () =>
        new InboundService({
          identities: unwiredChannelIdentities,
          conversations: unwiredConversationStarter,
          launcher: { launch: () => Promise.resolve() },
          completion: null,
          routes: null,
          outbound,
          statusNotice: false,
          admissionLimiter: null
        })
    ).toThrowError(ChannelError);
  });

  it('rejects invalid messages before touching the limiter', async () => {
    let limited = 0;
    const { service } = makeService({
      limiter: {
        allowChannelInbound: () => {
          limited += 1;
          return Promise.resolve();
        }
      }
    });
    await expect(service.admit(message({ text: '   ' }))).rejects.toMatchObject({
      code: 'channel_invalid'
    });
    await expect(service.admit(message({ provider: 'invalid/provider' }))).rejects.toMatchObject({
      code: 'channel_invalid'
    });
    expect(limited).toBe(0);
  });

  it('propagates admission limiter rejection (fail-closed port)', async () => {
    const { service } = makeService({
      limiter: {
        allowChannelInbound: () => Promise.reject(new ChannelRateLimitError(30_000))
      }
    });
    const error = await service.admit(message()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChannelRateLimitError);
    expect((error as ChannelRateLimitError).retryAfterMs).toBe(30_000);
  });

  it('maps unbound identities and empty actors to channel_identity_unbound', async () => {
    const unbound = makeService({
      identities: {
        resolveActor: () =>
          Promise.reject(
            new ChannelError('channel_identity_unbound', 'messaging: channel identity is not bound')
          )
      }
    });
    await expect(unbound.service.admit(message())).rejects.toMatchObject({
      code: 'channel_identity_unbound'
    });
    const empty = makeService({
      identities: { resolveActor: () => Promise.resolve({ tenantId: ' ', userId: 'u1' }) }
    });
    await expect(empty.service.admit(message())).rejects.toMatchObject({
      code: 'channel_identity_unbound'
    });
  });

  it('enforces the Host tenant restriction before any conversation', async () => {
    const { service, calls } = makeService();
    await expect(service.admitChannel('other-tenant', message())).rejects.toMatchObject({
      code: 'channel_event_unauthorized'
    });
    expect(calls.some((call) => call.startsWith('start:'))).toBe(false);
    const receipt = await service.admitChannel('t1', message());
    expect(receipt.created).toBe(true);
  });

  it('derives stable command/session ids and persists the route before launch', async () => {
    const { service, calls, launchCalls, outboundStore, routeStore } = makeService();
    const receipt = await service.admit(message());
    const commandId = stableChannelId('channel-event-', 'feishu', 'acc-1', 'evt-1');
    const sessionId = stableChannelId(
      'channel-session-',
      'feishu',
      'acc-1',
      'pt-1',
      'conv-1',
      't1',
      'u1'
    );
    // Legacy order: start → routes.Register → status notice → launch.
    expect(calls).toEqual(['resolve', `start:${commandId}`, 'launch']);
    expect(receipt.sessionId).toBe(sessionId);
    expect(launchCalls).toHaveLength(1);
    expect(launchCalls[0]).toMatchObject({
      collaborationId: sessionId,
      provider: 'feishu',
      accountId: 'acc-1',
      providerConversation: 'conv-1'
    });
    // The reply destination row landed before the launch (crash recovery).
    const route = await routeStore.claimDue(new Date(Date.now() + 1000), new Date(0), 8);
    expect(route.map((row) => row.runId)).toEqual([receipt.conversationId]);
    // Status notice enqueued exactly once for the fresh conversation.
    const notices = await outboundStore.claimDue(new Date(Date.now() + 1000), 8, new Date(0));
    expect(notices.map((row) => row.kind)).toEqual(['status_notice']);
  });

  it('suppresses the status notice on redelivery and when disabled', async () => {
    const redelivery = makeService({
      conversations: {
        startConversation: (request) =>
          Promise.resolve({
            sessionId: request.sessionId,
            conversationId: 'run-dup',
            created: false
          })
      }
    });
    await redelivery.service.admit(message());
    expect(
      await redelivery.outboundStore.claimDue(new Date(Date.now() + 1000), 8, new Date(0))
    ).toHaveLength(0);

    const disabled = makeService({ statusNotice: false });
    await disabled.service.admit(message());
    expect(
      await disabled.outboundStore.claimDue(new Date(Date.now() + 1000), 8, new Date(0))
    ).toHaveLength(0);
  });

  it('swallows launch failures (the durable route is the recovery path)', async () => {
    const warnings: string[] = [];
    const { service } = makeService({
      launcher: { launch: () => Promise.reject(new Error('runtime_down')) },
      onWarn: (warning) => warnings.push(warning)
    });
    const receipt = await service.admit(message());
    expect(receipt.created).toBe(true);
    expect(warnings).toEqual(['channel run launch failed']);
  });

  it('admits without a launcher (admission-only profile): no route, no launch', async () => {
    const { service, routeStore } = makeService({ launcher: null });
    const receipt = await service.admit(message());
    expect(receipt.created).toBe(true);
    expect(await routeStore.claimDue(new Date(Date.now() + 1000), new Date(0), 8)).toHaveLength(0);
  });

  it('unwired ports fail bounded, never fake admission', async () => {
    const { service } = makeService({
      identities: unwiredChannelIdentities,
      conversations: unwiredConversationStarter
    });
    await expect(service.admit(message())).rejects.toMatchObject({
      code: 'channel_unavailable'
    });
  });
});
