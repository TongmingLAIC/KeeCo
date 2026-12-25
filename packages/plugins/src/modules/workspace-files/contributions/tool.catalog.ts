import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 120,
  value: {
    module: 'workspace-files',
    entrypoint: '@keeco/plugins/workspace-files',
    owner: 'packages/plugins/src/modules/workspace-files',
    status: 'migrated',
    providerNames: { 工作区文件: 'Workspace files' },
    groups: [
      {
        provider: { id: '@keeco/workspace-files', name: '工作区文件' },
        domain: '文件',
        capabilities: [
          'workspace.files.list',
          'workspace.files.read',
          'workspace.files.glob',
          'workspace.files.search',
          'workspace.files.definition',
          'workspace.files.write',
          'workspace.files.edit',
          'workspace.files.remove',
          'workspace.files.observe',
          'workspace.files.mkdir',
          'workspace.files.move',
          'workspace.files.copy',
          'workspace.files.remove_node'
        ]
      }
    ],
    zh: {
      'workspace.files.list': [
        '浏览工作区文件',
        '列出当前工作区的文件列表与目录结构，逐层浏览目录，找到需要读取的文件。'
      ],
      'workspace.files.read': ['读取工作区文件', '读取当前工作区内有权访问的文件内容。'],
      'workspace.files.glob': [
        '按模式查找工作区文件',
        '按文件名或相对路径模式查找当前工作区中的文件。'
      ],
      'workspace.files.search': ['搜索工作区内容', '按关键词查找工作区中的文件和内容。'],
      'workspace.files.definition': [
        '查找代码定义',
        '根据本机工作区中的文件、版本和行列定位符号定义。'
      ],
      'workspace.files.observe': [
        '检查工作区目录版本',
        '读取文件或目录的当前版本，用于条件移动、复制和删除。'
      ],
      'workspace.files.mkdir': ['新建工作区文件夹', '在当前工作区中创建空文件夹，不覆盖已有路径。'],
      'workspace.files.move': [
        '移动工作区文件与目录',
        '移动或重命名当前工作区文件和目录，遵守源版本和目标冲突检查。'
      ],
      'workspace.files.copy': [
        '复制工作区文件与目录',
        '复制已保存内容及空目录，保留原文件，不覆盖目标。'
      ],
      'workspace.files.remove_node': [
        '删除工作区文件与目录',
        '删除指定文件或整个目录及其中内容，遵守源版本与任务确认约束。'
      ],
      'workspace.files.remove': [
        '删除工作区文件',
        '移除指定工作区文件；实际执行仍受文件权限和任务确认约束。'
      ]
    },
    en: {
      'workspace.files.list': [
        'Browse workspace files',
        'List the current workspace files and directory structure before selecting files to read.'
      ],
      'workspace.files.read': [
        'Read a workspace file',
        'Read an authorized file in the current workspace.'
      ],
      'workspace.files.glob': [
        'Find workspace files by pattern',
        'Match file names or path patterns in the current workspace.'
      ],
      'workspace.files.search': [
        'Search workspace content',
        'Find workspace files and content by keyword.'
      ],
      'workspace.files.definition': [
        'Find a code definition',
        'Locate a symbol definition at a position in a versioned local workspace file.'
      ],
      'workspace.files.observe': [
        'Inspect workspace path version',
        'Read the current path version for conditional file operations.'
      ],
      'workspace.files.mkdir': [
        'Create a workspace folder',
        'Create an empty workspace folder without overwriting existing paths.'
      ],
      'workspace.files.move': [
        'Move workspace files',
        'Move or rename authorized workspace files and folders.'
      ],
      'workspace.files.copy': [
        'Copy workspace files',
        'Copy authorized workspace files and folders.'
      ],
      'workspace.files.remove_node': [
        'Delete workspace files and folders',
        'Delete a file or folder tree under version and confirmation checks.'
      ],
      'workspace.files.remove': [
        'Delete a workspace file',
        'Remove an authorized file subject to task confirmation requirements.'
      ]
    }
  } satisfies ToolCatalogContribution
};
