import { requireCollaboration } from '../collaboration-bridge.js';
import { z } from 'zod';
import {
  AutomationAdmissionRefused,
  definitionDigest,
  type AutomationWork
} from '@keeco/automation';
import { readDisabledConnectionModules } from '@keeco/connections';
import { credentialKey } from '@keeco/credentials';
import type { RunLedgerScope } from './run-ledger.js';

const source = z.tuple([
  z.literal('feishu.inbox@1'),
  z.uuidv7(),
  z.uuidv7(),
  z.string().regex(/^oc_[\w-]{1,100}$/)
]);
const history = 'im-v1-message-list';
const inbox = 'mail-v1-user-mailbox-message-list';
const message = 'mail-v1-user-mailbox-message-get';
const fields = z.object({
  message_id: z.string().min(1).max(1024),
  subject: z.string().optional(),
  folder_id: z.literal('INBOX'),
  message_state: z.literal(1),
  internal_date: z
    .string()
    .regex(/^\d{13}$/)
    .optional(),
  body_plain_text: z.string().optional(),
  security_level: z.object({ is_risk: z.boolean() }).optional()
});
const chatEntry = z.object({
  message_id: z.string().regex(/^om_[\w-]{1,128}$/),
  msg_type: z.string(),
  create_time: z.string().regex(/^\d{13}$/),
  deleted: z.boolean().optional(),
  body: z.object({ content: z.string() }).optional()
});
const unavailable = () => new AutomationAdmissionRefused('automation_source_unavailable', true);
const snippet = (text: string) =>
  text.length <= 500 ? text : text.slice(0, 499).replace(/[\uD800-\uDBFF]$/, '') + '…';

/** A manual owner review pins one installation, account and conversation. Never poll it as a change source. */
export async function readFeishuInbox(d: RunLedgerScope, work: AutomationWork) {
  try {
    const { input, run } = work;
    const actor = { tenantId: run.tenantId, userId: run.ownerUserId };
    const target = input.targetSessionId;
    if (
      !target ||
      input.deliveryPolicy !== 'owner_review' ||
      input.source !== 'manual' ||
      input.permission !== 'request_approval' ||
      input.schedule.kind === 'change' ||
      input.reviewTools?.length ||
      input.reviewSources?.length !== 1
    )
      throw unavailable();
    const [, installationId, connectionId, chatId] = source.parse(
      input.reviewSources[0]!.split(':')
    );
    const { connections, automation } = d.runtime.context;
    const service = connections?.invocation;
    const credentials = d.credentialStore;
    const collaborationApplication = requireCollaboration();
    const provider = connections?.registry.providerOf(collaborationApplication.id);
    if (!service || !credentials || !provider || !connections.management) throw unavailable();
    const user = {
      tenantId: actor.tenantId,
      subjectId: actor.userId,
      subjectKind: 'user' as const
    };
    const binding = await d.feishuPlugin.resolve(user, installationId);
    if (!binding) throw unavailable();
    const primary = await d.localExecutionPrincipal(actor);
    const principal = { ...primary.localOwnerAuthentication, scope: actor };
    await connections.management.authorizeConnection(principal, connectionId, 'connection.bind');
    const core = d.connectionCoreStore;
    if (!core) throw unavailable();
    const account = await core.connectionOf(connectionId);
    if (!account?.externalAccountId || !account.providerAppId) throw unavailable();
    const external = await core.externalAccountOf(account.externalAccountId);
    if (
      !external?.subject ||
      external.subject.startsWith('app:') ||
      !external.tenantKey ||
      external.providerAppId !== account.providerAppId ||
      external.providerId !== collaborationApplication.id
    )
      throw unavailable();
    const signal = AbortSignal.timeout(20_000);
    const validate = async () => {
      signal.throwIfAborted();
      await d.feishuPlugin.assert(user, binding);
      const current = await automation.get(actor, run.taskId);
      const home = await d.residentAgentStore?.byHome(actor.tenantId, target);
      const session = await d.sessions.store.getSession(actor, target);
      if (
        !current.enabled ||
        current.definitionDigest !== definitionDigest(actor, input) ||
        home?.status !== 'active' ||
        home.ownerId !== principal.ownerId ||
        home.ownerUserId !== actor.userId ||
        home.agentId !== input.agentId ||
        session?.lifecycle !== 'open' ||
        session.ownerType !== 'human' ||
        session.ownerId !== actor.userId ||
        session.workspaceId !== primary.workspaceId ||
        (await d.projects.sessionProjects(actor, [target]))[target]
      )
        throw unavailable();
      const members = (await d.sessions.store.listMemberships(actor, target)).filter(
        (m) => m.status !== 'removed'
      );
      if (
        members.length !== 1 ||
        members[0]?.principalType !== 'human' ||
        members[0].principalId !== actor.userId ||
        members[0].status !== 'active' ||
        members[0].role !== 'owner'
      )
        throw unavailable();
      const row = await core.connectionOf(connectionId);
      const app = await core.appOf(external.providerAppId);
      if (
        app?.status !== 'active' ||
        app.providerId !== collaborationApplication.id ||
        row?.tenantId !== actor.tenantId ||
        row.userId !== actor.userId ||
        row.providerId !== collaborationApplication.id ||
        row.status !== 'active' ||
        row.externalAccountId !== external.id ||
        row.providerAppId !== external.providerAppId ||
        !['oauth-pkce', 'device-code'].includes(row.authMethod) ||
        !row.grantedScopes.includes('im:message.group_msg:get_as_user') ||
        !row.expiresAt ||
        !(Date.parse(row.expiresAt) > Date.now())
      )
        throw unavailable();
      const disabled = await readDisabledConnectionModules(
        credentials,
        actor.tenantId,
        connectionId,
        undefined,
        provider.hooks.defaultDisabledModules,
        provider.hooks.defaultModuleParent
      );
      if (disabled.includes('mcp-messages') || disabled.includes('mcp-mail')) throw unavailable();
      for (const op of [history, inbox, message]) {
        const tool = service.operationOf('feishu-mcp', op);
        if (
          tool?.effect !== 'none' ||
          (row.enabledOperations.length && !row.enabledOperations.includes(op)) ||
          !tool.requiredScopeAlternatives?.some((group) =>
            [...tool.requiredScopes, ...group].every((s) => row.grantedScopes.includes(s))
          )
        )
          throw unavailable();
      }
      z.object({
        subject: z.literal(external.subject),
        tenant: z.literal(external.tenantKey)
      }).parse(
        await credentials.readRecord(actor.tenantId, credentialKey('connection', connectionId))
      );
    };
    await validate();
    const read = async (operationId: string, args: Record<string, unknown>) => {
      const result = await service.invokeApplicationRead({
        principal,
        scope: actor,
        connectorId: 'feishu-mcp',
        connectionId,
        operationId,
        input: { arguments: args },
        signal,
        validateResourceAuthority: validate
      });
      return z.object({ structuredContent: z.record(z.string(), z.unknown()) }).parse(result.output)
        .structuredContent;
    };

    // Both the preparation and admission passes use the occurrence's window, including after a retry.
    const end = Math.floor(Date.parse(run.scheduledAt) / 1000);
    const start = end - 86400;
    const chat = z
      .object({
        items: z.array(chatEntry.extend({ chat_id: z.literal(chatId) })).max(12),
        has_more: z.boolean()
      })
      .parse(
        await read(history, {
          params: {
            container_id_type: 'chat',
            container_id: chatId,
            start_time: String(start),
            end_time: String(end),
            sort_type: 'ByCreateTimeDesc',
            page_size: 12
          }
        })
      );
    const mail = z
      .object({ items: z.array(z.string()).max(4), has_more: z.boolean() })
      .parse(
        await read(inbox, { params: { folder_id: 'INBOX', only_unread: true, page_size: 4 } })
      );
    const records = new Map<string, { title: string; 摘录: string }>();
    const gaps: string[] = [];
    if (chat.has_more) gaps.push('会话还有更早消息');
    if (mail.has_more) gaps.push('收件箱还有其他未读邮件');
    for (const item of chat.items) {
      if (item.deleted) continue;
      const stamp = Number(item.create_time);
      if (stamp < start * 1000 || stamp >= end * 1000) throw unavailable();
      const text =
        item.msg_type === 'text' && item.body
          ? z.object({ text: z.string() }).parse(JSON.parse(item.body.content)).text
          : undefined;
      if (!text) {
        gaps.push('未提取非文本消息 ' + item.message_id);
        continue;
      }
      records.set('im:' + item.message_id, {
        title:
          '飞书会话 ' + chatId + ' · ' + item.message_id + ' · ' + new Date(stamp).toISOString(),
        摘录: snippet(text)
      });
    }
    for (const id of new Set(mail.items)) {
      const item = fields
        .extend({ message_id: z.literal(id) })
        .parse((await read(message, { path: { message_id: id } })).message);
      if (item.security_level?.is_risk) {
        gaps.push('未展示风险邮件 ' + id);
        continue;
      }
      if (!item.body_plain_text) gaps.push('未取得邮件正文 ' + id);
      records.set('mail:' + id, {
        title:
          '飞书收件箱 · ' +
          id +
          ' · ' +
          snippet(item.subject ?? '无标题') +
          (item.internal_date ? ' · ' + new Date(Number(item.internal_date)).toISOString() : ''),
        摘录: snippet(item.body_plain_text ?? '')
      });
    }
    await validate();
    return JSON.stringify([
      {
        source: 'feishu.inbox@1',
        records: [
          {
            title: '本次读取范围',
            范围: '触发前 24 小时指定会话最近 12 条消息，收件箱最多 4 封未读邮件。只读文本，每条最多 500 字。',
            缺口: gaps.join('，') || '未发现分页或解析缺口'
          },
          ...records.values()
        ]
      }
    ]);
  } catch {
    throw unavailable();
  }
}
