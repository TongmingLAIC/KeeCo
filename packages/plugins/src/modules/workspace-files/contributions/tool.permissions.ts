import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 40,
  value: {
    module: 'workspace-files',
    definitions: [
      {
        id: 'workspace.files.write',
        title: '保存工作区文件',
        description: '在任务绑定的工作区中创建或保存文件，遵守文件访问权限与版本检查。',
        domain: '文件',
        delegated: false
      },
      {
        id: 'workspace.files.edit',
        title: '修改工作区文件',
        description: '修改任务绑定的工作区文件，遵守文件访问权限与版本检查。',
        domain: '文件',
        delegated: false
      }
    ]
  } as const satisfies ToolPermissionContribution
};
