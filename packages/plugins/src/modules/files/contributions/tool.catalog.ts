import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 20,
  value: {
    module: 'files',
    entrypoint: '@keeco/files',
    owner: 'packages/files',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/files', name: '文件与目录' },
        domain: '文件',
        capabilities: ['files.list', 'files.read', 'files.manage']
      }
    ],
    zh: {
      'files.list': ['浏览个人文件', '查看个人资料中的文件和目录，按名称查找资料。'],
      'files.read': ['查看文件信息', '查看文件信息和文本预览，方便选择要处理的资料。'],
      'files.manage': [
        '整理文件与目录',
        '创建、复制、移动、重命名或删除个人资料中的文件和目录。删除目录会同时移除其中的内容。'
      ]
    },
    en: {
      'files.list': ['Browse personal files', 'List files and folders in personal resources.'],
      'files.read': ['Inspect a file', 'Read file metadata and text previews.'],
      'files.manage': [
        'Organize files',
        'Create, copy, move, rename or delete personal files and folders.'
      ]
    }
  } satisfies ToolCatalogContribution
};
