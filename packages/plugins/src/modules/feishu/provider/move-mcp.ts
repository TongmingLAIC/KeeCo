import { ConnectorInvokeError } from '@keeco/connections';
import { z } from 'zod';
import { localTool } from './catalog-request.js';
import { token } from './domain-protocol.js';
import { transferFile } from './drive-mcp.js';
import {
  createFeishuFileMoveReader,
  createFeishuFileWriter,
  selectionSchema,
  type FeishuFileMoveSelection
} from './file-writes.js';
import type { OfficeLookup } from './office-mcp.js';

const denied = () =>
  new ConnectorInvokeError(
    'feishu_file_move_denied',
    '请核对当前文件类型、所在文件夹和目标文件夹。仅支持本人拥有的文件及源、目标文件夹。'
  );
const recent: number[] = [];
const metadata = z.object({
  metas: z
    .array(z.object({ doc_token: token, doc_type: z.string(), owner_id: z.string() }))
    .length(3),
  failed_list: z.array(z.unknown()).length(0).optional()
});
const page = z.object({
  files: z.array(z.object({ token, type: z.string(), parent_token: token })).max(200),
  has_more: z.boolean(),
  next_page_token: z.string().min(1).max(2048).optional()
});

async function verifyParent(selection: FeishuFileMoveSelection, get: OfficeLookup) {
  const { fileToken, fileType, sourceFolderToken } = selection;
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const result = page.safeParse(
      await get('drive/v1/files', {
        folder_token: sourceFolderToken,
        user_id_type: 'open_id',
        page_size: 200,
        page_token: cursor
      })
    );
    if (!result.success) break;
    const item = result.data.files.find((file) => file.token === fileToken);
    if (item) {
      if (item.type !== fileType || item.parent_token !== sourceFolderToken) break;
      return;
    }
    cursor = result.data.next_page_token;
    if (!result.data.has_more || !cursor || seen.has(cursor)) break;
    seen.add(cursor);
  }
  throw denied();
}
export const moveFile = localTool(
  {
    name: 'drive.files.move',
    title: '跨目录移动本人云盘文件或文件夹',
    service: 'drive',
    method: 'POST',
    path: '/open-apis/drive/v1/files/{file_token}/move',
    risk: 'high-risk-write',
    scopes: [
      ['space:document:move', 'space:document:retrieve', 'drive:drive.metadata:readonly'],
      ['drive:drive']
    ]
  },
  '仅移动本人持有、位于本人文件夹中的文件或文件夹到本人的另一文件夹。先确认文件类型、源目录、目标目录及共享范围。文件夹异步移动只查询本次受理的任务，pending 时请稍后核对目录，勿重复移动。',
  selectionSchema,
  (selection, _id, get) =>
    async ({ exec, send }) => {
      const { fileToken, fileType, sourceFolderToken, targetFolderToken } = selection;
      if (new Set([fileToken, sourceFolderToken, targetFolderToken]).size !== 3) throw denied();
      const writer = createFeishuFileWriter({
        identity: 'user',
        dataClasses: ['personal-write', 'enterprise-write'],
        async withAuthorizedMove(selected, signal, move) {
          // Folders are not supported by permission.members.auth. Prove ownership of
          // all three objects from live metadata instead of relying on OAuth scopes.
          const me = z
            .object({ open_id: z.string().regex(/^ou_[\w-]+$/) })
            .safeParse(await get('authen/v1/user_info'));
          if (!me.success) throw denied();
          const docs = [
            { doc_token: fileToken, doc_type: fileType },
            { doc_token: sourceFolderToken, doc_type: 'folder' },
            { doc_token: targetFolderToken, doc_type: 'folder' }
          ];
          const info = metadata.safeParse(
            await send(
              {
                method: 'POST',
                path: 'drive/v1/metas/batch_query',
                params: { user_id_type: 'open_id' },
                data: { request_docs: docs, with_url: false },
                read: (raw) => z.record(z.string(), z.unknown()).parse(raw)
              },
              false
            )
          );
          if (
            !info.success ||
            !docs.every((doc) =>
              info.data.metas.some(
                (entry) =>
                  entry.doc_token === doc.doc_token &&
                  entry.doc_type === doc.doc_type &&
                  entry.owner_id === me.data.open_id
              )
            )
          )
            throw denied();
          await verifyParent(selected, get);
          signal.throwIfAborted();
          const now = performance.now();
          while (recent.length && recent[0]! <= now - 60000) recent.shift();
          if (recent.length >= 20)
            throw new ConnectorInvokeError(
              'feishu_move_rate_limit',
              '移动次数已达每分钟上限，请稍后再试。'
            );
          recent.push(now);
          await move(selected);
        }
      });
      // Serialize the whole evidence check and move across all local connections,
      // including multiple connections to the same external account.
      return transferFile('move', exec.signal, async () => {
        const result = await writer.invoke('move-file', selection, exec);
        if (fileType !== 'folder')
          return z
            .object({ outcome: z.literal('moved') })
            .extend(selectionSchema.shape)
            .parse(result);
        const receipt = z.object({ taskId: token, outcome: z.literal('pending') }).parse(result);
        const evidence = { ...selection, fileType: 'folder' as const, taskId: receipt.taskId };
        const reader = createFeishuFileMoveReader({
          identity: 'user',
          dataClasses: ['personal-read', 'enterprise-read'],
          authorizeTask: async (taskId) => (taskId === receipt.taskId ? evidence : null)
        });
        try {
          const checked = await reader.invoke('read-move-task', { taskId: receipt.taskId }, exec);
          return z.record(z.string(), z.unknown()).parse(checked);
        } catch (error) {
          exec.signal.throwIfAborted();
          if (
            !(error instanceof ConnectorInvokeError) ||
            error.code !== 'feishu_file_move_unconfirmed'
          )
            throw error;
          return { ...evidence, outcome: 'pending' };
        }
      });
    }
);
