import { ConnectorInvokeError, type ConnectorDefinition } from '@keeco/connections';
import { z } from 'zod';
import { attachmentIdSchema, readUpload } from './attachment-mcp.js';
import { fileKey, imageKey, mediaMessage, recipient, sent } from './inbox-mcp.js';
import { performFeishuRequest, requestIdentifier } from './office-mcp.js';

const input = z.strictObject({
  receiveId: recipient.describe('已核对的目标群 chat_id 或同一应用下的成员 open_id。'),
  attachmentId: attachmentIdSchema,
  fileName: z.string().min(1).max(250).describe('本次消息中用户选定附件的完整原名。'),
  type: z.enum(['image', 'file']).describe('发送图片或普通文件，不能代替用户改换类型。')
});

// IM uploads require a tenant token. Keep both writes on one app connection,
// separate from the user-only send_media tool and from cloud Drive uploads.
export function createFeishuBotConnector(): ConnectorDefinition {
  return {
    id: 'feishu-bot',
    provider: 'feishu',
    version: '1.0.0',
    includeGrant: true,
    operations: [
      {
        id: 'send-attachment',
        title: '以飞书机器人身份发送附件',
        description:
          '用机器人把用户附在本次 KeeCo 消息中的照片或文件发到飞书群聊或单聊。先确认机器人身份、收件人、附件原名及发送类型。图片最多 10 MiB，普通文件最多 20 MiB。结果不明时核对原会话，不自动重发。',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: [],
        requiredScopeAlternatives: [
          ['im:resource:upload', 'im:message:send_as_bot'],
          ['im:resource', 'im:message:send_as_bot'],
          ['im:resource:upload', 'im:message'],
          ['im:resource', 'im:message']
        ],
        resourceType: 'feishu.bot-attachment',
        businessOperation: {
          scope: 'feishu.bot-attachment',
          objectFields: ['receiveId', 'attachmentId'],
          checkTool: ''
        },
        dataClasses: ['personal-write', 'enterprise-write', 'external-write'],
        credentialIdentities: ['app'],
        inputSchema: z.toJSONSchema(input),
        timeoutMs: 60_000
      }
    ],
    async invoke(operation, raw, exec) {
      exec.signal.throwIfAborted();
      const args = input.safeParse(raw);
      if (operation !== 'send-attachment' || !args.success || !exec.authority.runId)
        throw new ConnectorInvokeError('feishu_invalid_input', '请在会话中核对收件人和所选附件。');
      const uuid = requestIdentifier(exec, 'feishu-bot.send-attachment');
      const { receiveId, attachmentId, fileName, type } = args.data;
      const { name, content, mediaType } = await readUpload(exec.attachments, attachmentId);
      if (fileName !== name || !/\.[^.\s]+$/.test(name))
        throw new ConnectorInvokeError('feishu_attachment_invalid', '请核对附件原名和扩展名。');
      const image = type === 'image';
      if (
        image &&
        (content.byteLength > 10 * 1024 * 1024 ||
          !/^image\/(?:jpe?g|png|webp|gif|bmp|x-icon|vnd\.microsoft\.icon|tiff|heic)$/i.test(
            mediaType
          ))
      )
        throw new ConnectorInvokeError(
          'feishu_attachment_invalid',
          '请使用飞书支持的图片格式，最大 10 MiB。'
        );

      const form = new FormData();
      if (image) form.set('image_type', 'message');
      else {
        form.set('file_name', name);
        form.set('file_type', 'stream');
      }
      form.set(
        type,
        new Blob([new Uint8Array(content)], {
          type: image ? mediaType : 'application/octet-stream'
        }),
        name
      );
      const message = await performFeishuRequest(
        exec,
        exec.signal,
        {
          method: 'POST',
          path: image ? 'im/v1/images' : 'im/v1/files',
          transfer: 'upload',
          data: form,
          read: (value) =>
            mediaMessage(
              receiveId,
              image
                ? z.object({ image_key: imageKey }).parse(value)
                : z.object({ file_key: fileKey }).parse(value),
              uuid
            )
        },
        true
      );
      const receipt = await performFeishuRequest(
        exec,
        exec.signal,
        {
          method: 'POST',
          path: 'im/v1/messages',
          params: { receive_id_type: receiveId.startsWith('oc_') ? 'chat_id' : 'open_id' },
          data: message,
          read: (value) =>
            sent(type, receiveId).required({ chat_id: true, msg_type: true }).parse(value)
        },
        true
      );
      return { ...receipt, identity: 'app', receiveId, attachmentId, fileName };
    }
  };
}
