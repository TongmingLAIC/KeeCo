import { createDocumentOfficePlugin } from '@keeco/plugins/documents';
import { Context } from '@keeco/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDocumentPlugin, InMemoryDocumentStore, documentDigest } from '@keeco/document';
import {
  channelRegistryPlugin,
  createChannelAdapterPlugin,
  createChannelsPlugin,
  unwiredChannelIdentities,
  unwiredConversationStarter,
  InMemoryOutboundStore,
  OutboundDispatcher,
  OutboundService,
  type OutboundCipher,
  type InboundServiceOptions
} from '@keeco/channels';
import {
  createBudgetPlugin,
  createAgentDriverPlugin,
  createAgentLoopPlugin
} from '@keeco/execution-plane';
import { agentContextPlugin, agentContextConfigSchema } from '@keeco/agent-context';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { createInMemoryRateWindows } from '@keeco/quota';
import { InMemoryUsageStore, InMemoryUsageOutboxStore, type UsageEventInput } from '@keeco/usage';

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const roots: Context[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const ctx of roots.splice(0)) await ctx.fiber.dispose();
});
function root() {
  const ctx = new Context();
  roots.push(ctx);
  return ctx;
}
const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
const actor = { tenantId: 'tenant', userId: 'owner' };
const cipher: OutboundCipher = {
  seal: async (bytes) => bytes.toString('base64'),
  open: async (bytes) => Buffer.from(bytes, 'base64')
};
const inbound: InboundServiceOptions = {
  identities: unwiredChannelIdentities,
  conversations: unwiredConversationStarter,
  launcher: null,
  completion: null,
  routes: null,
  outbound: null,
  statusNotice: false,
  admissionLimiter: null
};
const event: UsageEventInput = {
  id: 'usage',
  tenantId: 'tenant',
  requestId: 'once',
  subjectUserId: null,
  modelCatalogId: null,
  modelId: 'test',
  routeId: null,
  providerId: null,
  protocol: 'openai.chat',
  status: 'succeeded',
  errorCode: null,
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
};

describe('core capability plugins use existing authorities', () => {
  it('drains a real Document transaction and remounts without losing its receipt', async () => {
    const ctx = root();
    const store = new InMemoryDocumentStore();
    const fiber = ctx.plugin(createDocumentPlugin(store));
    await fiber;
    const host = ctx.document;
    const started = latch();
    const finish = latch();
    const content = Buffer.from('document');
    const digest = documentDigest(content);
    const work = host.store.transact(actor, 'doc', 'once', digest, async (tx) => {
      started.release();
      await finish.promise;
      await tx.commit({
        id: 'doc',
        version: 1,
        content,
        digest,
        format: 'text',
        sourceName: 'doc.txt'
      });
      return { ok: true };
    });
    await started.promise;
    const closing = host.close();
    expect(host.released).toBe(false);
    await expect(host.store.checkReady()).rejects.toThrow('Document 插件已关闭。');
    finish.release();
    await work;
    await closing;
    await fiber.dispose();
    const next = ctx.plugin(createDocumentPlugin(store));
    await next;
    expect(
      new TextDecoder().decode((await ctx.document.store.readDocument(actor, 'doc', 0)).content)
    ).toBe('document');
    expect((await ctx.document.store.readReceipt(actor, 'doc', 'once')).response).toEqual({
      ok: true
    });
    await expect(
      ctx.document.store.readDocument({ ...actor, userId: 'other' }, 'doc', 0)
    ).rejects.toMatchObject({ code: 'document_not_found' });
  });

  it('unplugs one provider, drains a send, refuses stale senders and supports restoration', async () => {
    const ctx = root();
    await ctx.plugin(channelRegistryPlugin);
    const started = latch();
    const finish = latch();
    const first = ctx.plugin(
      createChannelAdapterPlugin({
        provider: 'feishu',
        sender: {
          async send() {
            started.release();
            await finish.promise;
          }
        }
      })
    );
    await first;
    const other = ctx.plugin(
      createChannelAdapterPlugin({ provider: 'dingtalk', sender: { async send() {} } })
    );
    await other;
    const registry = ctx.channelRegistry.registry;
    const old = registry.sender('feishu')!;
    const delivery = {
      tenantId: 'tenant',
      provider: 'feishu' as const,
      accountId: 'a',
      providerConversation: 'c',
      text: 'hello'
    };
    const sending = old.send(delivery);
    await started.promise;
    const closing = first.dispose();
    await vi.waitFor(() => expect(registry.sender('feishu')).toBeNull());
    expect(registry.sender('dingtalk')).not.toBeNull();
    await expect(old.send(delivery)).rejects.toMatchObject({ code: 'channel_unavailable' });
    finish.release();
    await sending;
    await closing;
    let restored = 0;
    await ctx.plugin(
      createChannelAdapterPlugin({
        provider: 'feishu',
        sender: {
          async send() {
            restored++;
          }
        }
      })
    );
    await registry.sender('feishu')!.send(delivery);
    expect(restored).toBe(1);
  });

  it('resolves each outbox delivery against the live provider registry', async () => {
    const ctx = root();
    await ctx.plugin(channelRegistryPlugin);
    let sent = 0;
    const adapter = ctx.plugin(
      createChannelAdapterPlugin({
        provider: 'feishu',
        sender: {
          async send() {
            sent++;
          }
        }
      })
    );
    await adapter;
    const store = new InMemoryOutboundStore();
    const service = new OutboundService(store, cipher);
    const dispatcher = new OutboundDispatcher(store, cipher, {
      get: (provider) => ctx.channelRegistry.registry.sender(provider) ?? undefined
    });
    await service.enqueue({
      actor,
      collaborationId: 'collab',
      runId: 'r1',
      provider: 'feishu',
      accountId: 'a',
      providerConversation: 'c',
      kind: 'final_reply',
      text: 'hello'
    });
    await adapter.dispose();
    await dispatcher.dispatchDue();
    expect(sent).toBe(0);
  });

  it('does not overlap channel scans and waits for an active scan on close', async () => {
    vi.useFakeTimers();
    const ctx = root();
    await ctx.plugin(channelRegistryPlugin);
    const finish = latch();
    const started = latch();
    let claims = 0;
    const store = new InMemoryOutboundStore();
    vi.spyOn(store, 'claimDue').mockImplementation(async () => {
      claims++;
      started.release();
      await finish.promise;
      return [];
    });
    const dispatcher = new OutboundDispatcher(store, cipher, new Map(), { scanIntervalMs: 10 });
    await ctx.plugin(createChannelsPlugin({ inbound, dispatcher, reconciler: null }));
    const host = ctx.channels;
    await vi.advanceTimersByTimeAsync(30);
    await started.promise;
    expect(claims).toBe(1);
    const closing = host.close();
    expect(host.released).toBe(false);
    finish.release();
    await closing;
    expect(host.released).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(claims).toBe(1);
    await expect(host.inbound.admitChannel('', {} as never)).rejects.toMatchObject({
      code: 'channel_unavailable'
    });
  });

  it('keeps failed usage replays pending instead of acknowledging a re-enqueue', async () => {
    const ctx = root();
    const store = new InMemoryUsageStore();
    const outbox = new InMemoryUsageOutboxStore();
    vi.spyOn(store, 'record').mockRejectedValue(new Error('database unavailable'));
    await ctx.plugin(
      createBudgetPlugin({ windows: createInMemoryRateWindows(), usage: { store, outbox } })
    );
    const host = ctx.budget;
    await host.ledger!.record(event);
    expect(await outbox.pendingCount()).toBe(1);
    expect(await host.flusher!.flushOnce()).toBe(0);
    expect(await outbox.pendingCount()).toBe(1);
    await host.close();
    expect(host.released).toBe(true);
    await expect(host.meter!.record(event)).rejects.toThrow('预算插件已关闭。');
    await expect(
      host.quota.checkRequest({ tenantId: 'tenant', subject: 'model', limit: 1, windowMs: 1000 })
    ).rejects.toThrow('预算插件已关闭。');
  });

  it('drains admitted metering and enforces tenant-scoped atomic rate budgets', async () => {
    const ctx = root();
    const store = new InMemoryUsageStore();
    const outbox = new InMemoryUsageOutboxStore();
    const finish = latch();
    const started = latch();
    const record = store.record.bind(store);
    vi.spyOn(store, 'record').mockImplementation(async (input) => {
      started.release();
      await finish.promise;
      return record(input);
    });
    await ctx.plugin(
      createBudgetPlugin({ windows: createInMemoryRateWindows(), usage: { store, outbox } })
    );
    const host = ctx.budget;
    const decisions = await Promise.all(
      Array.from({ length: 5 }, () =>
        host.quota.checkRequest({ tenantId: 'tenant', subject: 'model', limit: 2, windowMs: 1000 })
      )
    );
    expect(decisions.filter((d) => d.allowed)).toHaveLength(2);
    const recording = host.meter!.record(event);
    await started.promise;
    const closing = host.close();
    expect(host.released).toBe(false);
    finish.release();
    await recording;
    await closing;
    expect(await store.list('tenant')).toHaveLength(1);
  });

  // US11 slice (c): the three orchestration-plugin tests retired with the
  // outer-run authority (composition-revision restore semantics remain
  // covered by tests/cordis-composition-revisions.test.ts; channel
  // admission now rebuilds over the unified session surface).

  it('deactivates Office when Document disappears and binds it to the restored authority', async () => {
    const ctx = root();
    const store = new InMemoryDocumentStore();
    const document = ctx.plugin(createDocumentPlugin(store));
    await document;
    const office = ctx.plugin(
      createDocumentOfficePlugin({
        attachments: {
          async read() {
            throw new Error('No attachment');
          },
          async publish(_actor, id, name) {
            return { id, name };
          }
        },
        installationAuthorizer: { authorize: async () => true }
      })
    );
    await office;
    const original = ctx.office;
    const created = (await original.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'text', title: 'kept' }),
      'create'
    )) as { documentId: string };
    await document.dispose();
    await vi.waitFor(() => expect(original.released).toBe(true));
    await expect(original.invoke(actor, 'capabilities', '{}', '')).rejects.toThrow(
      'Office Cordis 插件已关闭。'
    );
    await ctx.plugin(createDocumentPlugin(store));
    await vi.waitFor(() => expect(ctx.office).toBeDefined());
    expect((await ctx.document.store.readDocument(actor, created.documentId, 0)).version).toBe(1);
    expect(ctx.office.released).toBe(false);
  });

  it('keeps Agent Loop unavailable without a budget dependency', async () => {
    const ctx = root();
    await ctx.plugin(agentContextPlugin, agentContextConfigSchema.parse({}));
    await ctx.plugin(createAgentDriverPlugin());
    const loop = ctx.plugin(
      createAgentLoopPlugin({
        store: new InMemoryRunStore(),
        scope,
        authority: 'test',
        targets: []
      })
    );
    await loop;
    expect(ctx.agentRuns).toBeUndefined();
    await loop.dispose();
  });
});
