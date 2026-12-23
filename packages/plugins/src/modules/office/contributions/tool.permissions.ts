import { parseInvocation } from '@keeco/office/portable';
import { OFFICE_USE_CAPABILITY } from '@keeco/office/task-policy';
import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

const changes = new Set([
  'startgeneration',
  'updateoutline',
  'generatepage',
  'transact',
  'compose',
  'undo',
  'redo'
]);

export default {
  order: 110,
  value: {
    module: 'office',
    documentTask: {
      grant: 'office.create',
      action: (operation) => 'office.' + operation,
      changesDocument: (operation) => changes.has(operation ?? ''),
      preview(id, args, inner) {
        if (
          id !== 'office.render' &&
          !(id === OFFICE_USE_CAPABILITY && args.operation === 'render')
        )
          return;
        const preview = parseInvocation('render', JSON.stringify(inner)).args;
        if (preview.theme && !preview.documentId)
          return {
            title: '浏览 Office 主题',
            label: '本次执行中预览主题封面；不含读取或修改已有文档、保存模板或修改默认主题。'
          };
      },
      defaultTitle: '新建文档',
      scopeLabel(resource) {
        const source =
          resource === 'existing'
            ? '这份文档'
            : resource === 'attachment'
              ? '此附件导入后的文档'
              : '本任务新建的 1 份文档';
        return source + '：编辑、检查、预览和生成会话内下载文件；不含发送、共享或覆盖外部文件。';
      }
    }
  } satisfies ToolPermissionContribution
};
