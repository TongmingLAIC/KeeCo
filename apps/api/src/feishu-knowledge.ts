import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  ChannelError,
  CHANNEL_CREDENTIAL_INSTALLATION,
  OutboundService,
  SqlOutboundStore,
  stableChannelId,
  type ChannelContent,
  type OutboundCipher
} from '@keeco/channels';
import { newEntityId } from '@keeco/ids';
import { SqlChannelEnterpriseTenantReader } from '@keeco/identity';
import { requireCollaboration } from './collaboration-bridge.js';
import { knowledgeProvider } from '@keeco/plugins/composition/knowledge-provider';
import type { AppConfig } from '@keeco/config';
import { pgTransaction, postgresEngine } from '@keeco/storage';
import type { ChannelRouteOptions } from './channels.js';

const help =
  '私聊发送 /kb on 个人知识库名称，点击卡片确认后，用「#入库 正文」或「/kb save 正文」收录。发送 /kb off 关闭。';
const expired = () => ({
  toast: { type: 'warning', content: '确认已失效，请重新发送 /kb on 和知识库名称。' }
});

type Actor = { tenantId: string; accountId: string; userId: string };
type Setting = {
  base_id: string;
  target_key: string;
  request_id: string;
  enabled_at: Date | null;
  recent: boolean;
};

// The same app can be registered again with identical credentials. Bind
// consent to its registration as well as to the authenticated payload.
async function lockRegistration(db: PoolClient, tenantId: string, appId: string) {
  const grant = await db.query<{ revision: string }>(
    `SELECT 'grant:'||created_at::text||':'||updated_at::text AS revision FROM credential_records
      WHERE tenant_id=$1 AND scope='feishu' AND record_id=$2 FOR SHARE`,
    [tenantId, CHANNEL_CREDENTIAL_INSTALLATION]
  );
  if (grant.rows[0]) return grant.rows[0].revision;
  const legacy = await db.query<{ revision: string }>(
    `SELECT 'legacy:'||created_at::text||':'||xmin::text AS revision FROM channel_credentials
      WHERE tenant_id=$1 AND provider='feishu' AND app_id=$2 FOR SHARE`,
    [tenantId, appId]
  );
  if (!legacy.rows[0])
    throw new ChannelError('channel_event_credentials', 'Channel registration changed.');
  return legacy.rows[0].revision;
}

async function destination(
  db: PoolClient,
  actor: Actor,
  target: { name: string } | { id: string }
) {
  const result = await db.query<{ id: string; name: string; engine_dataset_id: string }>(
    `SELECT id,name,engine_dataset_id FROM knowledge_bases
     WHERE tenant_id=$1 AND owner_user_id=$2 AND visibility='private'
       AND enabled AND status='ready' AND engine_type='embedded' AND engine_dataset_id<>''
       AND ${'name' in target ? 'name' : 'id'}=$3 FOR UPDATE`,
    [actor.tenantId, actor.userId, 'name' in target ? target.name : target.id]
  );
  const base = result.rows[0];
  return base && result.rowCount === 1
    ? {
        id: base.id,
        name: base.name,
        key: stableChannelId('target-', base.id, base.name, base.engine_dataset_id)
      }
    : null;
}

/** Join the embedded index, sealed outbox and receipt in one transaction.
 * A remote retrieval service cannot participate in this commit. */
export function feishuKnowledgeInteractions(options: {
  pool: Pool;
  cipher: OutboundCipher;
  knowledge: AppConfig['knowledge'];
  installation(db: PoolClient, actor: Actor): Promise<string | undefined>;
}): NonNullable<ChannelRouteOptions['interaction']> {
  const { pool, cipher } = options;
  const engine = postgresEngine(pool);
  const members = new SqlChannelEnterpriseTenantReader(engine);
  const outbound = new OutboundService(new SqlOutboundStore(engine), cipher);
  const service = knowledgeProvider?.localWriter(engine, options.knowledge);
  return async ({
    provider,
    tenantId,
    interaction: event,
    authorizationKey,
    credentialRevisionKey,
    assertActive
  }) => {
    if (provider !== 'feishu')
      throw new ChannelError('channel_invalid', 'Unsupported interaction.');
    await assertActive();
    return pgTransaction(pool, async (db) => {
      await db.query("SET LOCAL lock_timeout='1000ms'");
      await db.query('SELECT tenant_id FROM plugin_standard_tenants WHERE tenant_id=$1 FOR SHARE', [
        tenantId
      ]);
      const member = await members.lockClientMember(
        provider,
        event.providerTenantId,
        event.accountId,
        event.providerUserId
      );
      if (!member || member.tenantId !== tenantId)
        throw new ChannelError('channel_identity_unbound', 'Channel identity is not bound.');
      const actor = {
        tenantId,
        accountId: member.accountId,
        userId: member.userId,
        permissions: []
      };
      const requireInstallation = async () => {
        if ((await options.installation(db, actor)) !== authorizationKey)
          throw new ChannelError('channel_event_credentials', 'Channel installation changed.');
      };
      await requireInstallation();
      const source = stableChannelId(
        'source-',
        tenantId,
        actor.userId,
        member.accountId,
        member.linkedAt,
        member.externalIdentityId,
        authorizationKey,
        credentialRevisionKey,
        await lockRegistration(db, tenantId, event.accountId),
        event.accountId,
        event.providerTenantId,
        event.providerUserId,
        event.providerConversation
      );
      // Serialize enable, disable, and message delivery for this owner even
      // before the first settings row exists.
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'feishu-knowledge:' + tenantId + ':' + actor.accountId
      ]);
      const setting = (
        await db.query<Setting>(
          `SELECT base_id,target_key,request_id,enabled_at,
                requested_at > clock_timestamp()-interval '10 minutes' AS recent
           FROM feishu_knowledge_settings
          WHERE tenant_id=$1 AND account_id=$2 AND source_key=$3 AND user_id=$4 FOR UPDATE`,
          [tenantId, actor.accountId, source, actor.userId]
        )
      ).rows[0];
      if (event.action === 'knowledge.confirm') {
        if (
          !service ||
          !setting?.recent ||
          setting.enabled_at ||
          setting.request_id !== event.value
        )
          return expired();
        const sent = await db.query(
          `SELECT id FROM channel_outbound_messages
            WHERE tenant_id=$1 AND provider='feishu' AND account_id=$2 AND authorization_key=$3
              AND provider_conversation=$4 AND state='sent' AND kind='final_reply'
              AND run_id=$5 AND provider_message_ids @> $6::jsonb FOR SHARE`,
          [
            tenantId,
            event.accountId,
            authorizationKey,
            event.providerConversation,
            setting.request_id,
            JSON.stringify([event.messageId])
          ]
        );
        if (sent.rowCount !== 1) return expired();
        const base = await destination(db, actor, { id: setting.base_id });
        if (base?.key !== setting.target_key) return expired();
        await db.query(
          'UPDATE feishu_knowledge_settings SET enabled_at=clock_timestamp() WHERE tenant_id=$1 AND account_id=$2',
          [tenantId, actor.accountId]
        );
        await requireInstallation();
        return { toast: { type: 'success', content: '已启用。发送「#入库 正文」即可收录。' } };
      }
      const eventKey = stableChannelId(
        'message-',
        event.accountId,
        event.providerTenantId,
        event.messageId
      );
      const receipt = await db.query(
        `INSERT INTO feishu_knowledge_receipts(tenant_id,event_key) VALUES ($1,$2)
         ON CONFLICT DO NOTHING RETURNING event_key`,
        [tenantId, eventKey]
      );
      if (!receipt.rowCount) return { accepted: true, status: 'duplicate' };
      // Feishu actions expire in five minutes. Reclaim old duplicate markers
      // in small batches without scheduling a separate tenant-wide sweep.
      await db.query(
        `DELETE FROM feishu_knowledge_receipts WHERE tenant_id=$1 AND event_key IN
           (SELECT event_key FROM feishu_knowledge_receipts WHERE tenant_id=$1
               AND created_at<now()-interval '1 day' ORDER BY created_at LIMIT 32)`,
        [tenantId]
      );
      const runId = newEntityId();
      const reply = async (text: string, content?: ChannelContent) => {
        if (
          !(await outbound.enqueue({
            actor,
            provider,
            accountId: event.accountId,
            authorizationKey,
            providerConversation: event.providerConversation,
            collaborationId: source,
            runId,
            kind: 'final_reply',
            text,
            ...(content ? { content } : {})
          }))
        )
          throw new ChannelError('channel_outbound_unavailable', 'Channel receipt unavailable.');
        await requireInstallation();
        return { accepted: true, status: 'handled' };
      };
      if (event.action === 'knowledge.off') {
        await db.query(
          'DELETE FROM feishu_knowledge_settings WHERE tenant_id=$1 AND account_id=$2',
          [tenantId, actor.accountId]
        );
        return reply('已关闭飞书自动收录。此前收录的文档仍保留在个人知识库中。');
      }
      if (!service) return reply('当前服务未启用内置知识库索引，无法收录飞书消息。');
      if (event.action === 'knowledge.on') {
        const base = await destination(db, actor, { name: event.value });
        if (!base) return reply('请使用本人已启用的个人知识库完整名称，确认知识库已就绪后重试。');
        await db.query(
          `INSERT INTO feishu_knowledge_settings(tenant_id,account_id,user_id,source_key,base_id,target_key,request_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (tenant_id,account_id) DO UPDATE SET user_id=EXCLUDED.user_id, source_key=EXCLUDED.source_key,
             base_id=EXCLUDED.base_id,target_key=EXCLUDED.target_key,request_id=EXCLUDED.request_id,
             requested_at=EXCLUDED.requested_at,enabled_at=NULL`,
          [tenantId, actor.accountId, actor.userId, source, base.id, base.key, runId]
        );
        return reply('请确认收录设置。', requireCollaboration().consent(base.name, runId));
      }
      if (
        event.action !== 'knowledge.save' ||
        !setting?.enabled_at ||
        event.occurredAt < setting.enabled_at.getTime()
      )
        return reply(help);
      const base = await destination(db, actor, { id: setting.base_id });
      if (base?.key !== setting.target_key)
        return reply('个人知识库已变更或不可用，本次未收录。请重新发送 /kb on 和知识库名称。');
      const data = Buffer.from(event.value, 'utf8');
      const document = await service.createDocument(actor, base.id, {
        knowledgeBaseId: base.id,
        uploaderUserId: actor.userId,
        name:
          '飞书私聊-' +
          new Date(event.occurredAt).toISOString().slice(0, 10) +
          '-' +
          eventKey.slice(-12) +
          '.txt',
        mimeType: 'text/plain',
        sizeBytes: data.length,
        checksum: createHash('sha256').update(data).digest('hex'),
        data
      });
      const indexed = await service.syncDocumentProgress(actor, document.id);
      if (indexed.status !== 'indexed')
        throw new ChannelError('channel_unavailable', 'Index unavailable.');
      return reply('已收录到个人知识库，文档名为「' + indexed.name + '」。');
    });
  };
}
