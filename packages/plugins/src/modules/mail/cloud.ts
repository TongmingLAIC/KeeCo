import { z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorEffectUnknownError,
  ConnectorInvokeError,
  EgressError
} from '@keeco/connections';
import type { AccountHandle } from '@keeco/kernel-api';
import { inputs } from './inputs.js';
import { microsoftAccount } from './oauth.js';
import { gmail } from './gmail.js';
import { graph } from './graph.js';

type MailSession = Pick<AccountHandle, 'enabledOperations' | 'fetch' | 'markEffectStarted'> & {
  signal: AbortSignal;
};

const token = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[A-Za-z0-9_+/=-]+$/);
const reference = z.strictObject({
  mailbox: inputs['read-message'].shape.mailbox,
  messageId: z
    .string()
    .max(1024)
    .regex(/^[A-Za-z0-9_+-]+={0,2}$/)
    .describe('原收件列表中的 messageId。')
});

export const cloudInputs = {
  'list-inbox': inputs['list-inbox'].omit({ beforeUid: true }).extend({
    pageToken: token
      .optional()
      .describe('继续查询时使用上一页的 nextPageToken，保留筛选条件和每页封数。')
  }),
  'read-message': reference,
  'create-draft': inputs['create-draft'].extend({
    replyTo: reference.optional().describe('回复时指定同一收件箱的原邮件，新邮件省略。')
  })
};

export type CloudPage = z.infer<(typeof cloudInputs)['list-inbox']>;
export type CloudDraft = z.infer<(typeof cloudInputs)['create-draft']>;
export type CloudRead = <T>(
  url: URL | string,
  schema: z.ZodType<T>,
  headers?: Record<string, string>
) => Promise<T>;

async function json<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403)
      throw new ConnectorInvokeError(
        'mail_access_denied',
        '邮箱授权已失效或权限不足，请重新授权。'
      );
    if (response.status === 404)
      throw new ConnectorInvokeError(
        'mail_message_missing',
        '邮件已移动或删除，请重新获取收件箱列表。'
      );
    if (response.status === 429)
      throw new ConnectorInvokeError('mail_rate_limit', '邮箱服务访问频繁，请稍后重试。');
    throw new ConnectorInvokeError('mail_request_failed', '邮箱服务未完成请求，请检查邮箱与授权。');
  }
  return schema.parse(await response.json());
}

async function save(exec: MailSession, draft: { url: string; body: unknown }) {
  exec.signal.throwIfAborted();
  exec.markEffectStarted();
  try {
    const response = await exec.fetch(draft.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(draft.body),
      signal: exec.signal
    });
    if (response.status >= 500 || response.status === 408) {
      await response.body?.cancel().catch(() => {});
      throw new ConnectorEffectUnknownError();
    }
    const { id } = await json(response, z.object({ id: z.string().min(1).max(1024) }));
    return { saved: true, sent: false, draftId: id };
  } catch (error) {
    if (error instanceof ConnectionInvokeError || error instanceof ConnectorInvokeError)
      throw error;
    throw new ConnectorEffectUnknownError();
  }
}

export async function invokeCloud(
  provider: 'google-mail' | 'microsoft-mail',
  operation: string,
  input: unknown,
  exec: MailSession
) {
  const api = provider === 'google-mail' ? gmail : graph;
  const read: CloudRead = async (url, schema, headers = {}) =>
    json(await exec.fetch(url, { headers, signal: exec.signal }), schema);
  try {
    exec.signal.throwIfAborted();
    const email =
      provider === 'google-mail'
        ? await gmail.profile(read)
        : (await microsoftAccount(exec.fetch)).label;
    const mailbox = email + ' (' + (provider === 'google-mail' ? 'Gmail' : 'Microsoft') + ')';
    const checkMailbox = (source: string) => {
      if (source !== mailbox)
        throw new ConnectorInvokeError(
          'mail_account_mismatch',
          '所选邮箱与邮件不匹配，请重新选择邮箱并获取列表。'
        );
    };
    switch (operation) {
      case 'list-inbox': {
        const page = cloudInputs[operation].parse(input);
        const result = await api.list(read, page);
        return { email, mailbox, ...result };
      }
      case 'read-message': {
        const ref = reference.parse(input);
        checkMailbox(ref.mailbox);
        return { email, mailbox, ...(await api.read(read, ref.messageId)) };
      }
      case 'create-draft': {
        const draft = cloudInputs[operation].parse(input);
        if (draft.email !== email)
          throw new ConnectorInvokeError('mail_account_mismatch', '请核对保存草稿的邮箱地址。');
        if (draft.replyTo) {
          checkMailbox(draft.replyTo.mailbox);
          const { enabledOperations } = exec;
          if (enabledOperations.length && !enabledOperations.includes('read-message'))
            throw new ConnectorInvokeError(
              'mail_reply_scope',
              '回复草稿需要读取原邮件，请先授权阅读邮件或改为新建草稿。'
            );
        }
        const prepared = await api.draft(read, draft);
        return { email, mailbox, ...(await save(exec, prepared)) };
      }
      default:
        throw new ConnectorInvokeError('mail_operation_invalid', '不支持此邮箱操作。');
    }
  } catch (error) {
    exec.signal.throwIfAborted();
    if (
      error instanceof ConnectorInvokeError ||
      error instanceof ConnectionInvokeError ||
      error instanceof EgressError
    )
      throw error;
    throw new ConnectorInvokeError('mail_cloud_failed', '无法处理邮箱请求，请核对邮件和邮箱授权。');
  }
}
