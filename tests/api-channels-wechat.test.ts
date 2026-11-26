import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { messagingWorld } from './helpers/messaging-world.js';

import { wechatEncrypt, wechatSignature } from '@keeco/plugins/connections/channels/wechat';

/**
 * P19 batch 38: the wechat adapter is a fidelity port of the legacy Go
 * plugin (plaintext + encrypted callbacks, binding-code detection, echostr
 * verification, custom-send outbound). This PG test drives the wired stack:
 * fail-closed without rows, the encrypted ingress over the real seam, the
 * live URL-verification echo, the bounded binding boundary (P01 gap), and
 * the honest bounded admission on the unwired identity port.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const AES_KEY = 'p19batch38devonlywechatencodingaeskey000000'; // 43 chars
const APP_ID = 'wx_p19_batch38';
const TOKEN = 'p19_batch38_callback_token';

const INNER_TEXT = `<xml><ToUserName>gh</ToUserName><FromUserName>ow_p19_batch38</FromUserName><CreateTime>1700000001</CreateTime><MsgType>text</MsgType><Content>hello from wechat</Content><MsgId>987654321</MsgId></xml>`;

describePg(
  'wechat channel adapter — legacy fidelity over the credentials plane (PostgreSQL)',
  () => {
    it('fails closed unconfigured; verifies; echoes; binds bounded; admits bounded', async () => {
      const { built, pool, identity, testTenantId } = await messagingWorld(
        cleanup,
        'channel_wechat',
        'wechat'
      );
      await identity.createUser({
        email: 'member@example.com',
        displayName: 'Member',
        password: 'member-password-1'
      });

      await pool.query(`DELETE FROM channel_credentials WHERE provider = 'wechat'`);

      const cipher = wechatEncrypt(AES_KEY, INNER_TEXT, APP_ID);
      const envelope = `<xml><ToUserName><![CDATA[gh]]></ToUserName><Encrypt><![CDATA[${cipher}]]></Encrypt></xml>`;
      const query = `timestamp=1700000001&nonce=n0nce38&msg_signature=${wechatSignature(TOKEN, '1700000001', 'n0nce38', cipher)}`;

      // Unconfigured: the registered adapter fails closed.
      const unconfigured = await built.app.inject({
        method: 'POST',
        url: `/integrations/wechat/events?${query}`,
        headers: { 'content-type': 'application/xml' },
        payload: envelope
      });
      expect(unconfigured.statusCode).toBe(503);
      expect((unconfigured.json() as { error: { code: string } }).error.code).toBe(
        'channel_event_unavailable'
      );

      await pool.query(
        `INSERT INTO channel_credentials
         (tenant_id, provider, app_id, app_secret, encrypt_key, verification_token)
       VALUES ('${testTenantId}', 'wechat', $1, 'dev-only-app-secret', $2, $3)
       ON CONFLICT (tenant_id, provider) DO UPDATE SET
         encrypt_key = EXCLUDED.encrypt_key,
         verification_token = EXCLUDED.verification_token`,
        [APP_ID, AES_KEY, TOKEN]
      );

      // The official-account URL challenge is echoed unchanged after signature verification.
      const echo = 'echo_p19_batch38';
      const echoSig = wechatSignature(TOKEN, '1700000002', 'n0nce38e', '');
      const verify = await built.app.inject({
        method: 'GET',
        url: `/integrations/events?provider=wechat&echostr=${encodeURIComponent(echo)}&timestamp=1700000002&nonce=n0nce38e&signature=${echoSig}`
      });
      expect(verify.statusCode).toBe(200);
      expect(verify.body).toBe('echo_p19_batch38');

      // Bad signature: 401 before any decrypt side effect.
      const bad = await built.app.inject({
        method: 'POST',
        url: `/integrations/wechat/events?timestamp=1700000001&nonce=n0nce38&msg_signature=${'0'.repeat(40)}`,
        headers: { 'content-type': 'application/xml' },
        payload: envelope
      });
      expect(bad.statusCode).toBe(401);

      const unsigned = await built.app.inject({
        method: 'POST',
        url: '/integrations/wechat/events',
        headers: { 'content-type': 'application/xml' },
        payload: INNER_TEXT.replace('hello from wechat', 'bind a1b2c3')
      });
      expect(unsigned.statusCode).toBe(401);
      const plaintext = await built.app.inject({
        method: 'POST',
        url: `/integrations/wechat/events?timestamp=1700000001&nonce=n0nce38&signature=${wechatSignature(TOKEN, '1700000001', 'n0nce38', '')}`,
        headers: { 'content-type': 'application/xml' },
        payload: INNER_TEXT
      });
      expect(plaintext.statusCode).toBe(200);
      expect(plaintext.json()).toMatchObject({ reason: 'identity_unbound' });

      // A correctly signed text message decodes; the wired identity plane
      // finds no binding — 200 ignored identity_unbound (never fabricated).
      const message = await built.app.inject({
        method: 'POST',
        url: `/integrations/wechat/events?${query}`,
        headers: { 'content-type': 'application/xml' },
        payload: envelope
      });
      expect(message.statusCode).toBe(200);
      expect(message.json()).toMatchObject({
        accepted: true,
        status: 'ignored',
        reason: 'identity_unbound'
      });

      // A binding code is detected and reported bounded — the test profile
      // has no Redis, so the binder stays unwired and the branch keeps its
      // legacy 503 (never acknowledged as bound).
      const bindingInner = INNER_TEXT.replace(
        '<Content>hello from wechat</Content>',
        '<Content>bind a1b2c3</Content>'
      );
      const bindingCipher = wechatEncrypt(AES_KEY, bindingInner, APP_ID);
      const bindingEnvelope = `<xml><Encrypt>${bindingCipher}</Encrypt></xml>`;
      const bindingQuery = `timestamp=1700000003&nonce=n0nce38b&msg_signature=${wechatSignature(TOKEN, '1700000003', 'n0nce38b', bindingCipher)}`;
      const binding = await built.app.inject({
        method: 'POST',
        url: `/integrations/wechat/events?${bindingQuery}`,
        headers: { 'content-type': 'application/xml' },
        payload: bindingEnvelope
      });
      expect(binding.statusCode).toBe(503);
      expect((binding.json() as { error: { code: string } }).error.code).toBe(
        'channel_binding_unavailable'
      );

      await pool.query(`DELETE FROM channel_credentials WHERE provider = 'wechat'`);
    });
  }
);
