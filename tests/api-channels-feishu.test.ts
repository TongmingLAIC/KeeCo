import { newEntityId } from '@keeco/ids';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { writeChannelGrant } from '@keeco/channels';
import { SqlCredentialStore } from '@keeco/credentials';
import { createKnowledgeService } from '@keeco/plugins/knowledge';
import { accountWorld, managementCookie } from './helpers/account-world.js';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { testDatabaseConfigPath } from './helpers/bounded-test-database.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

const describePg = existsSync(testDatabaseConfigPath) ? describe : describe.skip;

const ENCRYPT_KEY = 'p19-batch35-test-encrypt-key';
const VERIFICATION_TOKEN = 'p19-batch35-verify-token';
const APP_ID = 'cli_p19_batch35';
const TIMESTAMP = String(Math.floor(Date.now() / 1000));
const NONCE = 'n0nce35';

function sign(body: string): string {
  return createHash('sha256')
    .update(`${TIMESTAMP}${NONCE}${ENCRYPT_KEY}${body}`, 'utf8')
    .digest('hex');
}

/** Legacy encryptForTest vector: AES-256-CBC, fixed iv, PKCS#7. */
function encryptForTest(plaintext: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const data = Buffer.from(plaintext, 'utf8');
  const padding = 16 - (data.length % 16);
  const padded = Buffer.concat([data, Buffer.alloc(padding, padding)]);
  const iv = Buffer.from('0123456789abcdef', 'utf8');
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false); // The explicit PKCS#7 layer above is the only padding.
  return Buffer.concat([iv, cipher.update(padded), cipher.final()]).toString('base64');
}

const CHALLENGE_BODY = JSON.stringify({
  type: 'url_verification',
  challenge: 'ch_batch35',
  token: VERIFICATION_TOKEN
});

function textEvent(eventId: string, text: string): string {
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: eventId,
      event_type: 'im.message.receive_v1',
      tenant_key: 'tenant_p19_batch35',
      app_id: APP_ID,
      token: VERIFICATION_TOKEN
    },
    event: {
      sender: {
        sender_id: { open_id: 'ou_p19_batch35' },
        sender_type: 'user',
        tenant_key: 'tenant_p19_batch35'
      },
      message: {
        chat_id: 'oc_p19_batch35',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text })
      }
    }
  });
}

async function knowledgeFlow(
  {
    built,
    pool,
    config
  }: Pick<Awaited<ReturnType<typeof accountWorld>>, 'built' | 'pool' | 'config'>,
  actor: { tenantId: string; userId: string },
  headers: (signature: string) => Record<string, string>
) {
  const service = createKnowledgeService(postgresEngine(pool), config.knowledge);
  const owner = { ...actor, permissions: [] };
  const personalBase = (name: string) =>
    service.create(owner, {
      name,
      description: '',
      kind: 'vector',
      visibility: 'private',
      ownerUserId: owner.userId,
      config: {},
      engineConfig: {}
    });
  const base = await personalBase('资料库');
  let card: { action: string; request: string } | undefined;
  const sent: string[] = [];
  const unexpected: string[] = [];
  let cardId = 'om_consent';
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const { pathname } = new URL(req.url);
    if (pathname === '/open-apis/auth/v3/tenant_access_token/internal')
      return Response.json({ code: 0, tenant_access_token: 'isolated' });
    if (pathname !== '/open-apis/im/v1/messages') {
      unexpected.push(pathname);
      throw new Error('Unexpected egress');
    }
    const payload = (await req.json()) as { msg_type: string; content: string; receive_id: string };
    sent.push(payload.receive_id);
    const consent = payload.msg_type === 'interactive';
    if (consent) card = JSON.parse(payload.content).body.elements[1].behaviors[0].value;
    return Response.json({
      code: 0,
      data: { message_id: consent ? cardId : 'om_reply_' + sent.length }
    });
  });
  if (!config.secrets?.masterKey) throw new Error('Expected an isolated test master key');
  const credentials = new SqlCredentialStore(
    postgresIsolatedEngine(pool),
    new SecretsBox({ masterKey: config.secrets.masterKey })
  );
  const changeSecret = (secret: string) =>
    writeChannelGrant(credentials, actor.tenantId, 'feishu', {
      appId: APP_ID,
      appSecret: secret,
      verificationToken: VERIFICATION_TOKEN,
      encryptKey: ENCRYPT_KEY,
      botOpenId: 'ou_bot_p19_batch35',
      groupMentions: true,
      timestampWindowSec: 0,
      agentId: 0
    });
  const deliver = async (envelope: unknown, status = 200) => {
    const payload = JSON.stringify({
      encrypt: encryptForTest(JSON.stringify(envelope), ENCRYPT_KEY)
    });
    const result = await built.app.inject({
      method: 'POST',
      url: '/integrations/feishu/tenants/' + actor.tenantId + '/events',
      headers: headers(sign(payload)),
      payload
    });
    expect(result.statusCode, result.body).toBe(status);
    return result.json();
  };
  const message = (id: string, text: string, status = 200, created = Date.now()) => {
    const envelope = JSON.parse(textEvent(newEntityId(), text));
    Object.assign(envelope.event.message, {
      message_id: 'om_' + id,
      create_time: String(created)
    });
    return deliver(envelope, status);
  };
  const confirm = (
    messageId = 'om_consent',
    chatId = 'oc_p19_batch35',
    openId = 'ou_p19_batch35',
    value = card
  ) =>
    deliver({
      schema: '2.0',
      header: {
        ...JSON.parse(textEvent(newEntityId(), '')).header,
        event_type: 'card.action.trigger'
      },
      event: {
        operator: { open_id: openId, tenant_key: 'tenant_p19_batch35' },
        action: { tag: 'button', value },
        context: { open_message_id: messageId, open_chat_id: chatId }
      }
    });
  const documents = () => service.listDocuments(owner, base.id, 10);
  await pool.query("DELETE FROM channel_credentials WHERE tenant_id=$1 AND provider='feishu'", [
    actor.tenantId
  ]);
  expect(await message('missing-secret', '/kb on 资料库', 503)).toMatchObject({
    error: { code: 'channel_event_unavailable' }
  });
  await changeSecret('isolated');
  expect(await message('on', '/kb on 资料库')).toMatchObject({ status: 'handled' });
  expect(await message('early', '#入库 未确认')).toMatchObject({ status: 'handled' });
  expect(await documents()).toHaveLength(0);
  const waitForCard = () =>
    vi.waitFor(
      async () => {
        const outbox = await pool.query(
          'SELECT state,last_failure_code FROM channel_outbound_messages WHERE run_id=(SELECT request_id FROM feishu_knowledge_settings)'
        );
        expect(outbox.rows).toMatchObject([{ state: 'sent' }]);
      },
      { timeout: 8000, interval: 100 }
    );
  await waitForCard();
  expect(card).toMatchObject({ action: 'keeco.knowledge.confirm' });
  expect(sent[0]).toBe('oc_p19_batch35');
  expect(await confirm('om_wrong')).toMatchObject({ toast: { type: 'warning' } });
  expect(await confirm('om_consent', 'oc_wrong')).toMatchObject({ toast: { type: 'warning' } });
  expect(await confirm('om_consent', 'oc_p19_batch35', 'ou_wrong')).toMatchObject({
    status: 'ignored',
    reason: 'identity_unbound'
  });
  await pool.query("UPDATE feishu_knowledge_settings SET requested_at=now()-interval '11 minutes'");
  expect(await confirm()).toMatchObject({ toast: { type: 'warning' } });
  await pool.query('UPDATE feishu_knowledge_settings SET requested_at=now()');
  expect(await confirm()).toMatchObject({ toast: { type: 'success' } });
  expect(await confirm()).toMatchObject({ toast: { type: 'warning' } });
  await message('delayed', '#入库 授权前正文', 200, Date.now() - 120_000);
  expect(await documents()).toHaveLength(0);
  // Failure to enqueue a durable reply must also roll back the index and
  // deduplication marker so Feishu can retry the very same message.
  await pool.query(
    'ALTER TABLE channel_outbound_messages ADD CONSTRAINT fail_enqueue CHECK (false) NOT VALID'
  );
  expect(await message('save', '#入库 资料正文', 503)).toMatchObject({
    error: { code: 'channel_admission_unavailable' }
  });
  await pool.query('ALTER TABLE channel_outbound_messages DROP CONSTRAINT fail_enqueue');
  expect(await documents()).toHaveLength(0);
  expect((await pool.query('SELECT id FROM embedded_knowledge_documents')).rowCount).toBe(0);
  expect(await message('save', '#入库 资料正文')).toMatchObject({ status: 'handled' });
  expect(await message('save', '#入库 资料正文')).toMatchObject({ status: 'duplicate' });
  expect(await documents()).toMatchObject([{ status: 'indexed' }]);
  expect(
    (
      await pool.query('SELECT source_content FROM embedded_knowledge_documents')
    ).rows[0].source_content.toString()
  ).toBe('资料正文');
  await pool.query('UPDATE knowledge_bases SET enabled=false WHERE id=$1', [base.id]);
  expect(await message('disabled', '/kb save 不可写')).toMatchObject({ status: 'handled' });
  await pool.query('UPDATE knowledge_bases SET enabled=true WHERE id=$1', [base.id]);
  await pool.query(
    "UPDATE knowledge_bases SET visibility='tenant',owner_user_id=NULL WHERE id=$1",
    [base.id]
  );
  expect(await message('shared', '/kb save 不可写')).toMatchObject({ status: 'handled' });
  await pool.query("UPDATE knowledge_bases SET visibility='private',owner_user_id=$2 WHERE id=$1", [
    base.id,
    actor.userId
  ]);
  await pool.query(
    "UPDATE enterprise_auth_settings SET enabled=false WHERE tenant_id=$1 AND provider='feishu'",
    [actor.tenantId]
  );
  expect(await message('unbound', '/kb save 不可写')).toMatchObject({
    status: 'ignored',
    reason: 'identity_unbound'
  });
  await pool.query(
    "UPDATE enterprise_auth_settings SET enabled=true WHERE tenant_id=$1 AND provider='feishu'",
    [actor.tenantId]
  );
  expect(await documents()).toHaveLength(1);
  expect(await message('explicit', '/kb save 显式收录')).toMatchObject({ status: 'handled' });
  expect(await documents()).toHaveLength(2);
  await changeSecret('rotated');
  expect(await message('rotation', '/kb save 已换密钥')).toMatchObject({ status: 'handled' });
  await changeSecret('isolated');
  expect(await message('restored', '/kb save 需重新确认')).toMatchObject({ status: 'handled' });
  expect(await message('off', '/kb off')).toMatchObject({ status: 'handled' });
  expect((await pool.query('SELECT account_id FROM feishu_knowledge_settings')).rowCount).toBe(0);
  expect(await message('closed', '/kb save 已关闭')).toMatchObject({ status: 'handled' });
  expect(await documents()).toHaveLength(2);

  // FS-E047–049: a delivered card is scoped to one request and one library.
  const replacement = await personalBase('项目备忘');
  cardId = 'om_first';
  await message('first', '/kb on 资料库');
  await waitForCard();
  const previous = card;
  cardId = 'om_second';
  await message('second', '/kb on 项目备忘');
  await waitForCard();
  expect(card?.request).not.toBe(previous?.request);
  expect(await confirm('om_first', undefined, undefined, previous)).toMatchObject({
    toast: { type: 'warning' }
  });
  expect(await confirm('om_second')).toMatchObject({ toast: { type: 'success' } });
  await message('link', '#入库 下周复盘 https://example.test/brief');
  await message('stop', '/kb off');
  await message('after-stop', '#入库 关闭后消息');
  expect(await documents()).toHaveLength(2);
  expect(await service.listDocuments(owner, replacement.id, 10)).toMatchObject([
    { status: 'indexed' }
  ]);
  expect(
    (await pool.query('SELECT source_content FROM embedded_knowledge_documents')).rows.map((row) =>
      row.source_content.toString()
    )
  ).toContain('下周复盘 https://example.test/brief');
  expect(unexpected).toEqual([]);
}

describePg(
  'Feishu bot admission through encrypted enterprise webhooks and account identity (PostgreSQL)',
  { timeout: 60_000 },
  () => {
    it('verifies app membership and requires a delivered consent card for private indexing', async () => {
      const tenantId = newEntityId();
      const admitted: { tenantId: string; userId: string }[] = [];
      const { built, pool, identity, accounts, config } = await accountWorld(
        cleanup,
        'channel_feishu',
        {
          runtime: { tenantId },
          secrets: { masterKey: generateMasterKey() },
          knowledge: { engine: 'embedded' },
          channels: { hostTokenKey: randomBytes(32).toString('base64'), statusNoticeEnabled: false }
        },
        {
          channelConversations: {
            async startConversation({ actor, sessionId }) {
              admitted.push(actor);
              return { sessionId, conversationId: newEntityId(), created: true };
            }
          },
          channelLauncher: { async launch() {} }
        }
      );
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Channel','organization','active') ON CONFLICT (id) DO NOTHING",
        [tenantId]
      );
      const member = await identity.createUser({
        email: 'member@example.com',
        displayName: 'Channel administrator',
        roles: ['tenant_admin'],
        password: 'member-password-1'
      });

      const headers = (signature: string) => ({
        'x-lark-request-timestamp': TIMESTAMP,
        'x-lark-request-nonce': NONCE,
        'x-lark-signature': signature,
        'content-type': 'application/json'
      });

      // Seed pool up front; rows from interrupted runs are cleared before the
      // "unconfigured" assertion so the fail-closed state is real.

      await pool.query(`DELETE FROM channel_credentials WHERE provider = 'feishu'`);

      // No credential row: the registered adapter fails closed.
      const unconfigured = await built.app.inject({
        method: 'POST',
        url: '/integrations/feishu/events',
        headers: headers(sign(CHALLENGE_BODY)),
        payload: CHALLENGE_BODY
      });
      expect(unconfigured.statusCode).toBe(503);
      expect((unconfigured.json() as { error: { code: string } }).error.code).toBe(
        'channel_event_unavailable'
      );

      // Seed one credential row with the full legacy webhook material.
      await pool.query(
        `INSERT INTO channel_credentials
         (tenant_id, provider, app_id, bot_open_id, encrypt_key, verification_token, group_mentions)
       VALUES ($4, 'feishu', $1, 'ou_bot_p19_batch35', $2, $3, true)
       ON CONFLICT (tenant_id, provider) DO UPDATE SET
         encrypt_key = EXCLUDED.encrypt_key,
         verification_token = EXCLUDED.verification_token,
         group_mentions = EXCLUDED.group_mentions`,
        [APP_ID, ENCRYPT_KEY, VERIFICATION_TOKEN, tenantId]
      );

      const encryptedChallenge = JSON.stringify({
        encrypt: encryptForTest(CHALLENGE_BODY, ENCRYPT_KEY)
      });
      const inactive = await built.app.inject({
        method: 'POST',
        url: '/integrations/feishu/events',
        headers: headers(sign(encryptedChallenge)),
        payload: encryptedChallenge
      });
      expect(inactive.statusCode, inactive.body).toBe(503);
      const login = await accounts.login({
        email: 'member@example.com',
        password: 'member-password-1',
        ip: null,
        userAgent: null,
        rememberMe: false
      });
      if (!login) throw new Error('Expected isolated administrator login');
      const adminHeaders = {
        cookie: await managementCookie(
          built.app,
          `${config.identity.cookieName}=${login.token}`,
          'member-password-1',
          tenantId
        ),
        origin: 'http://localhost',
        'x-keeco-credential-audience': 'management'
      };
      const installed = await built.app.inject({
        method: 'POST',
        url: '/api/v1/standard-plugins/builtins/feishu/install',
        headers: adminHeaders,
        payload: {}
      });
      expect(installed.statusCode, installed.body).toBe(200);
      const enabled = await built.app.inject({
        method: 'POST',
        url: `/api/v1/standard-plugins/installations/${installed.json().id}/enable`,
        headers: adminHeaders,
        payload: { expectedControlVersion: installed.json().controlVersion }
      });
      expect(enabled.statusCode, enabled.body).toBe(200);
      const challenge = await built.app.inject({
        method: 'POST',
        url: '/integrations/feishu/events',
        headers: headers(sign(encryptedChallenge)),
        payload: encryptedChallenge
      });
      expect(challenge.statusCode, challenge.body).toBe(200);
      expect(challenge.json()).toEqual({ challenge: 'ch_batch35' });

      const badSignature = await built.app.inject({
        method: 'POST',
        url: '/integrations/feishu/events',
        headers: headers('0'.repeat(64)),
        payload: CHALLENGE_BODY
      });
      expect(badSignature.statusCode).toBe(401);
      expect((badSignature.json() as { error: { code: string } }).error.code).toBe(
        'channel_event_unauthorized'
      );

      // Encrypted callback: the wrapper body is what gets signed, the plaintext
      // inside is the legacy 2.0 envelope.
      const encryptedMessage = JSON.stringify({
        encrypt: encryptForTest(
          textEvent('evt_p19_batch35', 'hello over the encrypted wire'),
          ENCRYPT_KEY
        )
      });
      const message = await built.app.inject({
        method: 'POST',
        url: '/integrations/feishu/events',
        headers: headers(sign(encryptedMessage)),
        payload: encryptedMessage
      });
      expect(message.statusCode).toBe(200);
      expect(message.json()).toMatchObject({
        accepted: true,
        status: 'ignored',
        reason: 'identity_unbound'
      });

      await pool.query(
        `INSERT INTO enterprise_auth_settings (tenant_id, provider, enabled, corp_id, client_id)
         VALUES ($1, 'feishu', true, 'tenant_p19_batch35', $2)`,
        [tenantId, APP_ID]
      );
      const bind = (clientId: string) =>
        accounts.authenticateFeishu(
          {
            clientId,
            openId: 'ou_p19_batch35',
            externalOrg: 'tenant_p19_batch35',
            email: member.email,
            displayName: member.displayName
          },
          { ip: null, userAgent: null },
          { kind: 'bind', authentication: login.principal.authentication }
        );
      const deliver = () =>
        built.app.inject({
          method: 'POST',
          url: '/integrations/feishu/events',
          headers: headers(sign(encryptedMessage)),
          payload: encryptedMessage
        });
      await bind('cli_other_app');
      expect((await deliver()).json()).toMatchObject({
        status: 'ignored',
        reason: 'identity_unbound'
      });
      await bind(APP_ID);
      const response = await deliver();
      expect(response.json(), response.body).toMatchObject({ status: 'admitted' });
      expect(admitted).toEqual([{ tenantId, userId: member.id }]);
      await knowledgeFlow({ built, pool, config }, { tenantId, userId: member.id }, headers);
      await pool.query(
        "DELETE FROM identity_account_external_identities WHERE provider='feishu' AND client_id=$1",
        [APP_ID]
      );
      expect((await deliver()).json()).toMatchObject({
        status: 'ignored',
        reason: 'identity_unbound'
      });
      expect(admitted).toHaveLength(1);

      // A valid signature/token authenticates the envelope; it does not supply
      // an absent application identity for the message's source binding.
      const noApp = JSON.parse(textEvent('evt_missing_app', 'missing source app'));
      delete noApp.header.app_id;
      const missingAppBody = JSON.stringify({
        encrypt: encryptForTest(JSON.stringify(noApp), ENCRYPT_KEY)
      });
      const missingApp = await built.app.inject({
        method: 'POST',
        url: '/integrations/feishu/events',
        headers: headers(sign(missingAppBody)),
        payload: missingAppBody
      });
      expect(missingApp.statusCode).toBe(401);
      expect(missingApp.json()).toMatchObject({
        error: { code: 'channel_event_unauthorized' }
      });

      // A correctly signed envelope with the wrong verification token is
      // rejected 401 (the seeded row requires the token).
      const noToken = textEvent('evt_p19_batch35_b', 'token should not pass').replace(
        `"token":"${VERIFICATION_TOKEN}"`,
        '"token":"wrong"'
      );
      const encryptedWrongToken = JSON.stringify({
        encrypt: encryptForTest(noToken, ENCRYPT_KEY)
      });
      const wrongToken = await built.app.inject({
        method: 'POST',
        url: '/integrations/feishu/events',
        headers: headers(sign(encryptedWrongToken)),
        payload: encryptedWrongToken
      });
      expect(wrongToken.statusCode).toBe(401);

      await pool.query(`DELETE FROM channel_credentials WHERE provider = 'feishu'`);
    });
  }
);
