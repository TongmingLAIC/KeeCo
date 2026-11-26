import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sendTelegramMessage } from '@keeco/plugins/connections/channels/telegram';

/**
 * P19 batch 39: telegram outbound fidelity — POST {apiBase}/bot{token}/
 * sendMessage with JSON {chat_id, text}; any transport error or status >=
 * 300 is delivery_failed; empty text/conversation is invalid_request and
 * never hits the wire. Assertions are made per request against a local HTTP
 * stand-in (same discipline as the dingtalk send tests).
 */

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly body: string;
}

const captured: CapturedRequest[] = [];
let standIn: Server | null = null;
let standInStatus = 200;

function startStandIn(): Promise<string> {
  captured.length = 0;
  standInStatus = 200;
  standIn = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      captured.push({
        method: request.method ?? '',
        url: request.url ?? '',
        body: Buffer.concat(chunks).toString('utf8')
      });
      response.statusCode = standInStatus;
      response.end(
        JSON.stringify(
          standInStatus === 200
            ? { ok: true, result: { message_id: 1 } }
            : { ok: false, error_code: standInStatus }
        )
      );
    });
  });
  return new Promise((resolve) => {
    standIn!.listen(0, '127.0.0.1', () => {
      const address = standIn!.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

afterEach(async () => {
  if (standIn !== null) {
    await new Promise((resolve) => standIn!.close(resolve));
    standIn = null;
  }
});

describe('telegram send — legacy fidelity', () => {
  it('posts {chat_id, text} to /bot{token}/sendMessage and accepts 2xx', async () => {
    const base = await startStandIn();
    await sendTelegramMessage('bot-token', { providerConversation: '7', text: 'hi there' }, base);
    expect(captured).toEqual([
      {
        method: 'POST',
        url: '/botbot-token/sendMessage',
        body: JSON.stringify({ chat_id: '7', text: 'hi there' })
      }
    ]);
  });

  it('treats status >= 300 as delivery_failed', async () => {
    const base = await startStandIn();
    standInStatus = 400;
    await expect(
      sendTelegramMessage('bot-token', { providerConversation: '7', text: 'hi' }, base)
    ).rejects.toThrow('delivery_failed');
  });

  it('treats a transport error as delivery_failed', async () => {
    await expect(
      sendTelegramMessage(
        'bot-token',
        { providerConversation: '7', text: 'hi' },
        'http://127.0.0.1:1'
      )
    ).rejects.toThrow('delivery_failed');
  });

  it('refuses empty text or conversation as invalid_request without sending', async () => {
    const base = await startStandIn();
    await expect(
      sendTelegramMessage('bot-token', { providerConversation: '7', text: '   ' }, base)
    ).rejects.toThrow('invalid_request');
    await expect(
      sendTelegramMessage('bot-token', { providerConversation: '', text: 'hi' }, base)
    ).rejects.toThrow('invalid_request');
    expect(captured).toEqual([]);
  });
});
