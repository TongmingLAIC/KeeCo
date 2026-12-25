import type { CollaborationJobReads } from '../../../composition/slots/collaboration.bridge.js';
import { z } from 'zod';

const catalog = {
  approval: ['approval.instances.get', 'approval.tasks.query'],
  group: ['im.chats.get']
};
const operations = {
  search: ['im-v1-chat-search'],
  group: ['discover', 'catalog-read'],
  chat: ['im-v1-message-list', 'im-v1-message-get'],
  message: ['im-v1-message-get'],
  mail: ['mail-v1-user-mailbox-message-list', 'mail-v1-user-mailbox-message-get'],
  approval: ['discover', 'catalog-read']
} as const;
const group = 'feishu-mcp';
const response = z.object({ structuredContent: z.record(z.string(), z.unknown()) });

export const jobReads: CollaborationJobReads = {
  group,
  operations,
  catalog,
  async read({ service, principal, account, signal, verify }, kind, args, name) {
    signal.throwIfAborted();
    const named = kind === 'group' || kind === 'approval';
    if (named ? !name || !catalog[kind].includes(name) : name !== undefined)
      throw new Error('飞书任务未授权此查询。');
    const operationId = named
      ? operations[kind][1]
      : kind === 'mail' && 'path' in args
        ? operations.mail[1]
        : operations[kind][0];
    if (service.operationOf(group, operationId)?.effect !== 'none')
      throw new Error('飞书任务仅允许读取。');
    const result = await service.invoke({
      origin: 'job',
      principal,
      scope: principal.scope,
      connectorId: group,
      connectionId: account.connectionId,
      subject: account.subject,
      operationId,
      input: name ? { name, arguments: args } : { arguments: args },
      signal,
      validateResourceAuthority: verify
    });
    await verify();
    signal.throwIfAborted();
    return response.parse(result.output).structuredContent;
  }
};
