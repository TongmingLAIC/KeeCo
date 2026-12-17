import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { EgressService, type EgressBindInput, type AuthorizedFetch } from '@keeco/connections';
import { ConfirmedDeliveryRejection, type OutboundDelivery } from '@keeco/channels';
import { createInstalledFeishuChannelAdapter } from '@keeco/plugins/feishu/channels';
import {
  createFeishuChannelDeliveryAuthority,
  FEISHU_CHANNEL_SEND_OPERATION,
  FEISHU_CHANNEL_UPDATE_OPERATION
} from '../apps/api/src/feishu-channel-delivery-authority.js';

const origin = 'https://open.feishu.cn';
const tokenUrl = origin + '/open-apis/auth/v3/tenant_access_token/internal';
const messageUrl = origin + '/open-apis/im/v1/messages?receive_id_type=chat_id';
const selected: OutboundDelivery = {
  tenantId: newEntityId(),
  provider: 'feishu',
  accountId: 'cli_selected',
  providerConversation: 'chat:room-selected',
  text: 'hello'
};
const tokenInit = {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ app_id: selected.accountId, app_secret: 'isolated-secret' })
};
const messageInit = {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-token' },
  body: JSON.stringify({
    receive_id: 'room-selected',
    msg_type: 'text',
    content: JSON.stringify({ text: 'hello' })
  })
};
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

it.each(['missing-declaration', 'restricted-obligation'] as const)(
  'enforces message-send classification: %s',
  async (mode) => {
    const f = fixture({
      missingMessageSendClass: mode === 'missing-declaration',
      externalWriteOnlyObligation: mode === 'restricted-obligation'
    });
    await expect(f.adapter.sender!.send(selected)).rejects.toThrow();
    expect(f.requests).toEqual([]);
  }
);

function fixture(
  options: {
    beforeSendPrepare?: () => void;
    response?: () => Response;
    auditFailure?: boolean;
    operationId?: string;
    missingLifecycle?: 'close' | 'settle';
    failSecondBind?: boolean;
    missingMessageSendClass?: boolean;
    externalWriteOnlyObligation?: boolean;
  } = {}
) {
  const context = new Context();
  cleanup.push(() => context.fiber.dispose());
  const events: string[] = [];
  const requests: Request[] = [];
  const gateways: AuthorizedFetch[] = [];
  let active = true;
  const refresh = vi.fn(async () => ({ token: 'must-not-refresh' }));
  const egress = new EgressService(context, {
    auditRequired: true,
    auditSink: (entry) => {
      events.push(`${entry.activity}:${entry.outcome}`);
      if (options.auditFailure && entry.activity === 'agent-call' && entry.outcome === 'response')
        throw new Error('audit sink failed');
    }
  });
  const bind = (authentication: boolean): EgressBindInput => ({
    tenantId: selected.tenantId,
    connectionId: newEntityId(),
    call: { runId: newEntityId(), callId: newEntityId() },
    ...(authentication ? { activity: 'authentication' as const } : {}),
    operation: {
      id: authentication ? 'authorize' : (options.operationId ?? FEISHU_CHANNEL_SEND_OPERATION),
      title: 'Isolated test',
      version: '1',
      effect: authentication ? 'none' : 'external-unknown',
      dataClasses: authentication
        ? []
        : options.missingMessageSendClass
          ? ['external-write']
          : ['external-write', 'message-send'],
      requiredScopes: [],
      resourceType: 'feishu.message',
      inputSchema: {},
      timeoutMs: 5000
    },
    obligations: [
      {
        kind: 'egress-check',
        dataClasses: options.externalWriteOnlyObligation
          ? ['external-write']
          : ['external-write', 'message-send']
      }
    ],
    credential: {
      read: async () => {
        events.push(authentication ? 'token:credential' : 'send:credential');
        if (!active) throw new Error('revoked');
        return null;
      }
    },
    markEffectStarted: () => events.push('effect'),
    refresh: { refresh },
    provider: {
      id: 'feishu',
      title: 'Feishu',
      appTypes: ['enterprise'],
      clientTypes: ['confidential'],
      authMethods: ['secret-input'],
      scopes: {},
      endpoints: { origins: [origin] },
      hooks: {},
      transport: {
        prepare: async () => {
          events.push(authentication ? 'token:prepare' : 'send:prepare');
          if (!authentication) options.beforeSendPrepare?.();
          return {
            send: async (request) => {
              events.push(authentication ? 'token:send' : 'send:send');
              requests.push(request);
              return authentication
                ? Response.json({ code: 0, tenant_access_token: 'isolated-token' })
                : (options.response?.() ??
                    Response.json({ code: 0, data: { message_id: 'message-created' } }));
            }
          };
        }
      }
    }
  });
  const authority = createFeishuChannelDeliveryAuthority({
    egress: {
      bind(input) {
        if (options.failSecondBind && gateways.length === 1) throw new Error('bind failed');
        const result = egress.bind(input);
        gateways.push(result);
        if (options.missingLifecycle) {
          const incomplete: AuthorizedFetch = Object.assign(
            (...args: Parameters<AuthorizedFetch>) => result(...args),
            { boundOrigins: result.boundOrigins },
            options.missingLifecycle === 'close'
              ? { settle: () => result.settle!() }
              : { close: () => result.close!() }
          );
          return incomplete;
        }
        return result;
      }
    },
    prepare: async () => ({ authentication: bind(true), delivery: bind(false) })
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('ambient fetch forbidden');
    })
  );
  const adapter = createInstalledFeishuChannelAdapter({
    credentials: {
      resolve: async () => ({
        tenantId: selected.tenantId,
        provider: 'feishu',
        appId: selected.accountId,
        appSecret: 'isolated-secret',
        verificationToken: '',
        encryptKey: '',
        botOpenId: '',
        groupMentions: false,
        timestampWindowSec: 300,
        agentId: 0
      })
    },
    withDelivery: authority
  });
  return {
    authority,
    adapter,
    events,
    requests,
    gateways,
    refresh,
    revoke: () => {
      active = false;
    }
  };
}

it('uses real egress final credential checks, effect marking and transport in order, then closes both capabilities', async () => {
  const f = fixture();
  expect(await f.adapter.sender!.send(selected)).toEqual({ messageIds: ['message-created'] });
  expect(f.events).toEqual([
    'token:prepare',
    'authentication:prepared',
    'token:credential',
    'token:send',
    'authentication:response',
    'send:prepare',
    'agent-call:prepared',
    'send:credential',
    'effect',
    'send:send',
    'agent-call:response'
  ]);
  expect(fetch).not.toHaveBeenCalled();
  for (const capability of f.gateways)
    await expect(capability(tokenUrl, tokenInit)).rejects.toThrow();
  expect(f.requests).toHaveLength(2);
});

it('sends escaped Markdown within the card request budget through the authorized route', async () => {
  const f = fixture();
  const text = '"'.repeat(11_998) + '📄周报';
  const receipt = await f.adapter.sender!.send({
    ...selected,
    content: { type: 'markdown', text }
  });
  const requests = f.requests.slice(1);
  expect(requests.length).toBeGreaterThan(1);
  expect(receipt?.messageIds).toHaveLength(requests.length);
  const fragments = [];
  for (const request of requests) {
    const body = await request.text();
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(30_000);
    const part = JSON.parse(body);
    expect(part).toMatchObject({ receive_id: 'room-selected', msg_type: 'interactive' });
    fragments.push(JSON.parse(part.content).body.elements[0].content);
  }
  expect(fragments.join('')).toBe(text);
});

it('rejects an oversized serialized native card before requesting a token', async () => {
  const f = fixture();
  const card = {
    schema: '2.0',
    body: { elements: [{ tag: 'markdown', content: '"'.repeat(10_000) }] }
  };
  await expect(
    f.adapter.sender!.send({
      ...selected,
      content: { type: 'card', format: 'feishu-card-2.0', card, fallbackText: '周报' }
    })
  ).rejects.toMatchObject({ code: 'channel_outbound_invalid' });
  expect(f.requests).toEqual([]);
});

it('does not begin a business effect when authority is revoked during transport preparation', async () => {
  const f = fixture({ beforeSendPrepare: () => f.revoke() });
  await expect(f.adapter.sender!.send(selected)).rejects.toThrow();
  expect(f.events).not.toContain('effect');
  expect(f.events).not.toContain('send:send');
});

it.each([
  {
    url: 'https://elsewhere.example/open-apis/im/v1/messages?receive_id_type=chat_id',
    body: messageInit.body
  },
  {
    url: messageUrl,
    body: JSON.stringify({
      receive_id: 'other-room',
      msg_type: 'text',
      content: '{"text":"hello"}'
    })
  },
  {
    url: messageUrl,
    body: JSON.stringify({
      receive_id: 'room-selected',
      msg_type: 'text',
      content: '{"text":"changed"}'
    })
  },
  { url: origin + '/open-apis/im/v1/messages?receive_id_type=open_id', body: messageInit.body }
])(
  'refuses mismatched request target or content before business egress: $url',
  async ({ url, body }) => {
    const f = fixture();
    await expect(
      f.authority(selected, async (request) => {
        await request(tokenUrl, tokenInit, 'token');
        return request(url, { ...messageInit, body });
      })
    ).rejects.toThrow();
    expect(f.requests).toHaveLength(1);
    expect(f.events).not.toContain('effect');
  }
);

it('binds card updates to the selected message id and rejects wrong operation manifests', async () => {
  const update = {
    ...selected,
    messageId: 'message-selected',
    content: { type: 'markdown' as const, text: 'changed' }
  };
  const f = fixture({ operationId: FEISHU_CHANNEL_UPDATE_OPERATION });
  await expect(
    f.authority(update, async (request) => {
      await request(tokenUrl, tokenInit, 'token');
      return request(origin + '/open-apis/im/v1/messages/other-message', {
        method: 'PATCH',
        headers: messageInit.headers,
        body: '{"content":"{}"}'
      });
    })
  ).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
  const wrong = fixture({ operationId: 'read-message' });
  await expect(wrong.adapter.sender!.send(selected)).rejects.toThrow();
  expect(wrong.requests).toEqual([]);
});

it.each([307, 401])('never follows or refresh-retries a business response %i', async (status) => {
  const f = fixture({
    response: () =>
      new Response('{}', {
        status,
        headers: { location: origin + '/open-apis/im/v1/messages/other' }
      })
  });
  await expect(f.adapter.sender!.send(selected)).rejects.toThrow();
  expect(f.requests).toHaveLength(2);
  expect(f.refresh).not.toHaveBeenCalled();
});

it('keeps response-audit failure observable even if a task swallows the request error', async () => {
  const f = fixture({ auditFailure: true });
  await expect(
    f.authority(selected, async (request) => {
      await request(tokenUrl, tokenInit, 'token');
      try {
        await request(messageUrl, messageInit);
      } catch {
        /* gateway settlement must still fail */
      }
      return 'incorrect success';
    })
  ).rejects.toMatchObject({ code: 'egress_audit_failed' });
  expect(f.events).toContain('effect');
});

it('bounds response bytes and cancels an oversized body without confirming rejection after a send', async () => {
  const cancel = vi.fn();
  const f = fixture({
    response: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024 + 1));
          },
          cancel
        })
      )
  });
  const error = await f.adapter.sender!.send(selected).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(ConfirmedDeliveryRejection);
  expect(cancel).toHaveBeenCalledOnce();
});

it('does not allow a callback to replay a successful request', async () => {
  const f = fixture();
  const error = await f
    .authority(selected, async (request) => {
      await request(tokenUrl, tokenInit, 'token');
      await request(messageUrl, messageInit);
      return request(messageUrl, messageInit);
    })
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(ConfirmedDeliveryRejection);
  expect(f.requests).toHaveLength(2);
});

it('refuses a different bearer token even when the destination still matches', async () => {
  const f = fixture();
  await expect(
    f.authority(selected, async (request) => {
      await request(tokenUrl, tokenInit, 'token');
      return request(messageUrl, {
        ...messageInit,
        headers: { ...messageInit.headers, authorization: 'Bearer other-application-token' }
      });
    })
  ).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
});

it.each(['close', 'settle'] as const)(
  'refuses capabilities missing mandatory %s lifecycle',
  async (missingLifecycle) => {
    const f = fixture({ missingLifecycle });
    const task = vi.fn(async () => 'incorrect success');
    await expect(f.authority(selected, task)).rejects.toThrow();
    expect(task).not.toHaveBeenCalled();
    expect(f.requests).toEqual([]);
  }
);

it('closes the first capability when binding the second fails', async () => {
  const f = fixture({ failSecondBind: true });
  await expect(f.adapter.sender!.send(selected)).rejects.toThrow();
  expect(f.gateways).toHaveLength(1);
  await expect(f.gateways[0]!(tokenUrl, tokenInit)).rejects.toThrow();
  expect(f.requests).toEqual([]);
});

it.each(['none', 'token', 'first-part'] as const)(
  'cannot return success with incomplete delivery: %s',
  async (stage) => {
    const f = fixture();
    await expect(
      f.authority({ ...selected, text: 'x'.repeat(13_000) }, async (request) => {
        if (stage !== 'none') await request(tokenUrl, tokenInit, 'token');
        if (stage === 'first-part')
          await request(messageUrl, {
            ...messageInit,
            body: JSON.stringify({
              receive_id: 'room-selected',
              msg_type: 'text',
              content: JSON.stringify({ text: 'x'.repeat(12_000) })
            })
          });
        return 'incorrect success';
      })
    ).rejects.toThrow();
  }
);

it.each([{ code: 123 }, {}, { code: '0' }])(
  'cannot swallow unsuccessful or malformed business response %j',
  async (body) => {
    const f = fixture({ response: () => Response.json(body) });
    await expect(
      f.authority(selected, async (request) => {
        await request(tokenUrl, tokenInit, 'token');
        await request(messageUrl, messageInit).catch(() => undefined);
        return 'incorrect success';
      })
    ).rejects.toThrow();
  }
);
