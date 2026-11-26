import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChannelCredentialsReader } from '@keeco/channels';
import {
  createDingtalkChannelAdapter,
  sendDingtalkMessage
} from '@keeco/plugins/connections/channels/dingtalk';

/**
 * P19 batch 37: fidelity port of the legacy Go
 * `plugins/builtin/channel/dingtalk/main_test.go` send vector plus the
 * group-conversation branch and the failure chain. The legacy plugin is
 * send-only; these tests pin the exact upstream call shapes (oauth token
 * body, x-acs-dingtalk-access-token header, userIds vs openConversationId
 * routing, msgKey sampleText) against a local HTTP stand-in.
 */

const CREDENTIALS = { appId: 'app-1', appSecret: 'secret', robotCode: 'robot-1' };

interface RecordedRequest {
  path: string;
  tokenHeader: string;
  body: string;
}

function dingtalkUpstream(
  handler?: (request: RecordedRequest) => { code: number } | { accessToken: string }
): Promise<{ server: Server; url: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const recorded: RecordedRequest = {
        path: req.url ?? '',
        tokenHeader: req.headers['x-acs-dingtalk-access-token']?.toString() ?? '',
        body
      };
      requests.push(recorded);
      const outcome = handler?.(recorded);
      if (recorded.path === '/v1.0/oauth2/accessToken') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(outcome ?? { accessToken: 'tok-1', expireIn: 7200 }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          outcome ?? {
            processQueryKey: 'query-1',
            invalidStaffIdList: [],
            flowControlledStaffIdList: []
          }
        )
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}`, requests });
    });
  });
}

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe('dingtalk outbound sender — legacy send fidelity', () => {
  it('delivers a private text message exactly as the Go plugin did', async () => {
    const upstream = await dingtalkUpstream();
    cleanup.push(() => new Promise((resolve) => upstream.server.close(resolve)));
    await sendDingtalkMessage(
      CREDENTIALS,
      { providerConversation: 'staff:staff-9', text: 'hello' },
      upstream.url
    );
    expect(upstream.requests).toHaveLength(2);
    const [token, send] = upstream.requests;
    expect(token?.path).toBe('/v1.0/oauth2/accessToken');
    expect(token?.body).toContain('"appKey":"app-1"');
    expect(token?.body).toContain('"appSecret":"secret"');
    expect(send?.path).toBe('/v1.0/robot/oToMessages/batchSend');
    expect(send?.tokenHeader).toBe('tok-1');
    expect(send?.body).toContain('"userIds":["staff-9"]');
    expect(send?.body).toContain('"robotCode":"robot-1"');
    expect(send?.body).toContain('"msgKey":"sampleText"');
    expect(send?.body).toContain('"msgParam":"{\\"content\\":\\"hello\\"}"');
  });

  it('routes cid: conversations to the group send endpoint', async () => {
    const upstream = await dingtalkUpstream();
    cleanup.push(() => new Promise((resolve) => upstream.server.close(resolve)));
    await sendDingtalkMessage(
      CREDENTIALS,
      { providerConversation: 'cid:oc-7', text: 'group hello' },
      upstream.url
    );
    const send = upstream.requests[1];
    expect(send?.path).toBe('/v1.0/robot/groupMessages/send');
    expect(send?.body).toContain('"openConversationId":"oc-7"');
  });

  it('fails with delivery_failed on token or send rejection', async () => {
    const noToken = await dingtalkUpstream(() => ({ code: 5000 }));
    cleanup.push(() => new Promise((resolve) => noToken.server.close(resolve)));
    await expect(
      sendDingtalkMessage(CREDENTIALS, { providerConversation: 'staff:9', text: 'x' }, noToken.url)
    ).rejects.toThrow('delivery_failed');

    const sendFails = await dingtalkUpstream((request) =>
      request.path === '/v1.0/oauth2/accessToken' ? { accessToken: 'tok-1' } : { code: 999 }
    );
    cleanup.push(() => new Promise((resolve) => sendFails.server.close(resolve)));
    await expect(
      sendDingtalkMessage(
        CREDENTIALS,
        { providerConversation: 'staff:9', text: 'x' },
        sendFails.url
      )
    ).rejects.toThrow('delivery_failed');
  });

  it('rejects empty text or conversation as invalid_request', async () => {
    await expect(
      sendDingtalkMessage(CREDENTIALS, { providerConversation: 'staff:9', text: '   ' })
    ).rejects.toThrow('invalid_request');
    await expect(
      sendDingtalkMessage(CREDENTIALS, { providerConversation: ' ', text: 'hi' })
    ).rejects.toThrow('invalid_request');
  });

  it('resolves credentials from the plane and fails closed without a row', async () => {
    const upstream = await dingtalkUpstream();
    cleanup.push(() => new Promise((resolve) => upstream.server.close(resolve)));
    const reader = (
      row: {
        appId: string;
        appSecret: string;
        botOpenId: string;
      } | null
    ): ChannelCredentialsReader => ({
      resolve: () =>
        Promise.resolve(
          row === null
            ? null
            : {
                tenantId: 'local',
                provider: 'dingtalk' as const,
                appId: row.appId,
                appSecret: row.appSecret,
                verificationToken: '',
                botOpenId: row.botOpenId,
                encryptKey: '',
                groupMentions: false,
                timestampWindowSec: 0,
                agentId: 0
              }
        )
    });
    const sender = createDingtalkChannelAdapter({
      credentials: reader({ appId: 'app-1', appSecret: 'secret', botOpenId: 'robot-1' }),
      apiBase: upstream.url
    });
    await sender.sender!.send({
      tenantId: 'local',
      provider: 'dingtalk',
      accountId: 'app-1',
      providerConversation: 'staff:staff-9',
      text: 'hello'
    });
    expect(upstream.requests).toHaveLength(2);

    const unconfigured = createDingtalkChannelAdapter({
      credentials: reader(null),
      apiBase: upstream.url
    });
    await expect(
      unconfigured.sender!.send({
        tenantId: 'local',
        provider: 'dingtalk',
        accountId: 'app-1',
        providerConversation: 'staff:staff-9',
        text: 'hello'
      })
    ).rejects.toThrow();
  });
});
