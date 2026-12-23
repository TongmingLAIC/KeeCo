import { z } from 'zod';
import type {
  FeishuWorkCoverage,
  FeishuWorkRead,
  FeishuWorkRecord,
  FeishuWorkSettings
} from '@keeco/contracts';
import type { RunLedgerScope } from './run-ledger.js';
import {
  canSkipItem,
  createWorkAuthority,
  rateLimited,
  WorkSourceError,
  type AccountSelection,
  type WorkActor
} from './feishu-work-reader-authority.js';
import { approvalRecords, purchaseRecords } from './feishu-work-reader-approvals.js';

type Options = {
  actor: WorkActor;
  signal: AbortSignal;
  now: Date;
  cursors: Record<string, string>;
  revalidate: () => Promise<void>;
  tracked: readonly FeishuWorkRecord[];
};

const page = z.object({
  has_more: z.boolean(),
  page_token: z.string().min(1).max(4096).optional()
});
const chatId = z.string().regex(/^oc_[\w-]{1,100}$/);
const messageId = z.string().regex(/^om_[\w-]{1,128}$/);
const mailId = z.string().min(1).max(1024);
const millis = z.string().regex(/^\d{13}$/);
const chatMessage = z.object({
  chat_id: chatId,
  message_id: messageId,
  msg_type: z.string(),
  create_time: millis,
  body: z.object({ content: z.string() }).optional(),
  thread_id: z.string().optional(),
  root_id: z.string().optional(),
  parent_id: z.string().optional(),
  deleted: z.boolean().optional()
});
const mailMessage = z.object({
  message_id: mailId,
  message_state: z.literal(1),
  folder_id: z.literal('INBOX'),
  internal_date: millis.optional(),
  thread_id: z.string().optional(),
  subject: z.string().optional(),
  body_plain_text: z.string().optional(),
  body_preview: z.string().optional(),
  security_level: z.object({ is_risk: z.boolean() }).optional()
});
const chatPage = page.extend({ items: z.array(chatMessage).max(50) });
const mailPage = page.extend({ items: z.array(mailId).max(20) });
const messageKinds = new Map([
  ['image', '图片'],
  ['audio', '语音'],
  ['file', '文件'],
  ['interactive', '卡片'],
  ['post', '富文本'],
  ['media', '视频']
]);

function publicGap(error: unknown) {
  if (rateLimited(error)) return '飞书请求已限流，五分钟后重试。';
  if (error instanceof WorkSourceError) return error.message;
  if (error instanceof z.ZodError) return '飞书返回的字段不完整或与所选范围不符，无法核实。';
  if (error instanceof Error && 'code' in error) {
    if (
      [
        'authorization_refused',
        'connection_scope',
        'connection_reauth',
        'connection_expired',
        'feishu_mcp_not_available'
      ].includes(String(error.code))
    )
      return '请检查飞书连接和读取权限，恢复后重新核对。';
  }
  return '读取飞书未成功，请检查连接、权限和资源是否可见。';
}

function excerpt(text: string, gaps: Set<string>) {
  if (text.length <= 2000) return text;
  gaps.add('部分来件仅取前 2,000 字。');
  return text.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function createFeishuWorkReader(d: RunLedgerScope) {
  const open = createWorkAuthority(d);

  async function searchChats(
    settings: AccountSelection,
    actor: WorkActor,
    query: string,
    signal: AbortSignal
  ) {
    const access = await open(settings, actor, signal, {}, async () => {});
    const result = await access.personal('search', {
      params: { query: z.string().trim().min(1).max(64).parse(query), page_size: 50 }
    });
    return page
      .extend({ items: z.array(z.object({ chat_id: chatId, name: z.string() })).max(50) })
      .parse(result)
      .items.map((item) => ({ id: item.chat_id, name: item.name }));
  }

  async function verify(
    settings: FeishuWorkSettings,
    actor: WorkActor,
    signal: AbortSignal,
    cursors: Record<string, string> = {}
  ) {
    const access = await open(settings, actor, signal, { ...cursors }, async () => {});
    if (settings.chatIds.length) {
      const { row } = await access.check('chat', true);
      if (row.grantedScopes.includes('im:message.p2p_msg:get_as_user'))
        await access.check('group', true);
    }
    if (settings.mail !== 'off') await access.check('mail', true);
    if (settings.approvals) await access.check('approval', true);
    if (settings.purchase) {
      await access.check('form', true);
      await access.check('budget', true);
    }
  }

  async function read(settings: FeishuWorkSettings, options: Options): Promise<FeishuWorkRead> {
    const { actor, signal, revalidate, tracked } = options;
    const cursors = { ...options.cursors };
    const access = await open(settings, actor, signal, cursors, revalidate);
    const coverage: FeishuWorkCoverage[] = [];
    const records: FeishuWorkRecord[] = [];
    const now = options.now.toISOString();
    async function scan(source: string, run: (gaps: Set<string>) => Promise<number>) {
      const gaps = new Set<string>();
      const before = records.length;
      let count: number;
      const retry = source + '.retry';
      try {
        if (Number(cursors[retry]) > options.now.getTime())
          throw new WorkSourceError('飞书请求限流，等待下一次检查。');
        delete cursors[retry];
        count = await run(gaps);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && 'code' in error && error.code === 'egress_audit_failed')
          throw error;
        if (rateLimited(error)) cursors[retry] = String(options.now.getTime() + 300000);
        count = records.length - before;
        gaps.add(publicGap(error));
      }
      coverage.push({ source, checkedAt: now, read: count, complete: !gaps.size, gaps: [...gaps] });
    }

    // Chat page tokens belong to one frozen time window. No later record advances a partial window.
    for (const id of settings.chatIds)
      await scan(id, async (gaps) => {
        const { row } = await access.check('chat');
        if (row.grantedScopes.includes('im:message.p2p_msg:get_as_user')) {
          const info = await access.personal('group', { path: { chat_id: id } }, 'im.chats.get');
          if (
            !z
              .object({ chat_mode: z.enum(['group', 'topic']), chat_id: z.literal(id).optional() })
              .safeParse(info).success
          )
            throw new WorkSourceError('未能确认这是群聊，未读取消息。');
        }
        const end = Math.floor(options.now.getTime() / 1000);
        const until = Number(cursors[id + '.end'] ?? end);
        const through = Number(cursors[id] ?? until - 86400);
        const start = Math.max(0, through - (cursors[id] ? 120 : 0));
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(until) ||
          until > end ||
          until <= start
        )
          throw new WorkSourceError('时间窗口已改变，请检查系统时钟。');
        const next = id + '.page';
        let token = cursors[next];
        delete cursors[next];
        cursors[id + '.end'] = String(until);
        const rows = new Map<string, FeishuWorkRecord>();
        const skipped = new Map<string, Set<string>>();
        const accept = (item: z.infer<typeof chatMessage>, inWindow: boolean) => {
          const at = Number(item.create_time);
          if (item.chat_id !== id || (inWindow && (at < start * 1000 || at >= until * 1000)))
            throw new WorkSourceError('群消息范围不符，已停止本次读取。');
          const thread = item.thread_id || item.root_id || item.parent_id;
          let text = '';
          if (!item.deleted) {
            if (item.msg_type !== 'text') {
              const kind = messageKinds.get(item.msg_type) ?? '其他非文本';
              const ids = skipped.get(kind) ?? new Set<string>();
              skipped.set(kind, ids.add(item.message_id));
              return;
            }
            if (!item.body) {
              gaps.add('有群消息正文不可见。');
              return;
            }
            try {
              text = excerpt(
                z.object({ text: z.string().min(1) }).parse(JSON.parse(item.body.content)).text,
                gaps
              );
            } catch {
              gaps.add('有群消息正文无法解析。');
              return;
            }
          }
          rows.set(item.message_id, {
            source: 'chat',
            scope: id,
            id: item.message_id,
            at: new Date(at).toISOString(),
            text,
            ...(item.deleted ? { deleted: true } : {}),
            ...(thread ? { thread } : {})
          });
        };
        const used = new Set<string>();
        for (let i = 0; i < 3; i++) {
          if (token) used.add(token);
          const result = chatPage.parse(
            await access.personal('chat', {
              params: {
                container_id_type: 'chat',
                container_id: id,
                start_time: String(start),
                end_time: String(until),
                sort_type: 'ByCreateTimeAsc',
                page_size: 50,
                ...(token ? { page_token: token } : {})
              }
            })
          );
          for (const item of result.items) accept(item, true);
          token = result.has_more ? result.page_token : undefined;
          if (result.has_more && (!token || used.has(token))) {
            throw new WorkSourceError('群消息分页中断，下次重新核对该时段。');
          }
          if (!token) break;
        }
        if (token) {
          cursors[next] = token;
          gaps.add('群消息仍有后续页面。');
        } else {
          delete cursors[id + '.end'];
          cursors[id] = String(until);
          if (until < end) gaps.add('前次分页已读完，下一轮继续检查新消息。');
        }
        let failures = 0;
        for (const record of tracked) {
          if (record.source !== 'chat' || record.scope !== id || rows.has(record.id)) continue;
          try {
            const result = await access.personal('message', {
              path: { message_id: messageId.parse(record.id) }
            });
            const item = z
              .array(chatMessage)
              .parse(result.items)
              .find((row) => row.message_id === record.id);
            if (!item) throw new WorkSourceError('未取得跟进中的群消息。');
            accept(item, false);
            failures = 0;
          } catch (error) {
            signal.throwIfAborted();
            if (!canSkipItem(error)) {
              records.push(...rows.values());
              throw error;
            }
            gaps.add('有跟进中的群消息未能复核。' + publicGap(error));
            if (++failures >= 3) break;
          }
        }
        for (const [kind, ids] of skipped) gaps.add('未解析' + ids.size + '条' + kind + '消息。');
        records.push(...rows.values());
        return rows.size;
      });

    if (settings.mail !== 'off')
      await scan('INBOX', async (gaps) => {
        const unread = settings.mail === 'unread';
        const ids = new Set<string>();
        const listed = async (token?: string) => {
          const result = mailPage.parse(
            await access.personal('mail', {
              params: {
                folder_id: 'INBOX',
                only_unread: unread,
                page_size: 10,
                ...(token ? { page_token: token } : {})
              }
            })
          );
          for (const id of result.items) ids.add(id);
          if (result.has_more && (!result.page_token || result.page_token === token))
            throw new WorkSourceError('邮箱分页中断，下次从首页核对。');
          return result.has_more ? result.page_token : undefined;
        };
        const next = await listed();
        const resume = cursors.INBOX;
        delete cursors.INBOX;
        let token = next;
        if (next) {
          try {
            token = await listed(resume || next);
          } catch (error) {
            signal.throwIfAborted();
            if (!canSkipItem(error)) throw error;
            gaps.add(publicGap(error));
            token = next;
          }
        }
        if (!unread)
          for (const r of tracked)
            if (r.source === 'mail' && r.scope === 'INBOX') ids.add(mailId.parse(r.id));
        if (unread && tracked.some((r) => r.source === 'mail' && !ids.has(r.id)))
          gaps.add('部分跟进邮件未在本次未读列表中，未读取其正文。');
        let count = 0;
        let failures = 0;
        for (const id of ids) {
          try {
            const data = await access.personal('mail', { path: { message_id: id } });
            const item = mailMessage.extend({ message_id: z.literal(id) }).parse(data.message);
            failures = 0;
            if (item.security_level?.is_risk) {
              gaps.add('已跳过风险邮件。');
              continue;
            }
            if (!item.internal_date) {
              gaps.add('部分邮件未取得收件时间，已跳过。');
              continue;
            }
            if (!item.body_plain_text) gaps.add('部分邮件仅能看到标题或预览。');
            const text = item.body_plain_text || (item.body_preview ? item.body_preview + '…' : '');
            if (!text && !item.subject) continue;
            records.push({
              source: 'mail',
              id,
              scope: 'INBOX',
              at: new Date(Number(item.internal_date)).toISOString(),
              text: excerpt(text, gaps),
              ...(item.subject ? { title: excerpt(item.subject, gaps) } : {}),
              ...(item.thread_id ? { thread: item.thread_id } : {})
            });
            count++;
          } catch (error) {
            signal.throwIfAborted();
            if (!canSkipItem(error)) {
              if (resume) cursors.INBOX = resume;
              throw error;
            }
            gaps.add(publicGap(error));
            if (++failures >= 3) {
              token = resume || next;
              break;
            }
          }
        }
        if (token) {
          cursors.INBOX = token;
          gaps.add('收件箱仍有其他邮件，未覆盖全部来件。');
        }
        return count;
      });

    if (settings.approvals) {
      await scan('approvals', async (gaps) => {
        const tasks = await approvalRecords(access, tracked, cursors, now, gaps);
        records.push(...tasks);
        return tasks.length;
      });
      if (settings.purchase) {
        const rule = settings.purchase;
        await scan('purchase', async (gaps) => {
          const tasks = coverage.at(-1);
          if (!tasks?.complete && !tasks?.read) {
            await access.check('form');
            throw new WorkSourceError('待办读取未成功，未查询采购资料。');
          }
          return purchaseRecords(access, records, rule, gaps, !options.cursors.appIdentity);
        });
      }
    }
    signal.throwIfAborted();
    await revalidate();
    return { records, coverage, cursors };
  }
  return { read, verify, searchChats };
}
