import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 110,
  value: {
    module: 'office',
    entrypoint: '@keeco/plugins/documents',
    owner: 'packages/plugins/src/modules/office',
    status: 'migrated',
    providerNames: { 办公文档: 'Office documents' },
    executor: 'keeco-office',
    groups: [
      {
        provider: { id: '@keeco/office', name: '办公文档' },
        domain: '办公文档',
        capabilities: [
          'office.capabilities',
          'office.compose',
          'office.confirm',
          'office.create',
          'office.export',
          'office.generatepage',
          'office.inspect',
          'office.listproposals',
          'office.open',
          'office.propose',
          'office.reject',
          'office.render',
          'office.startgeneration',
          'office.transact',
          'office.undo',
          'office.redo',
          'office.updateoutline',
          'office.listtemplates',
          'office.listthemes',
          'office.savetemplate',
          'office.confirmtemplate',
          'office.revoketemplate',
          'office.listbrands',
          'office.savebrand',
          'office.confirmbrand',
          'office.revokebrand',
          'office.applybrand',
          'office.getdefaults',
          'office.setdefaults',
          'office.previewtemplate',
          'office.use'
        ]
      }
    ],
    zh: {
      'office.use': ['处理会话中的办公文档', '读取和编辑当前会话中获准使用的文档及选中内容。'],
      'office.capabilities': ['查看文档处理能力', '了解当前可用的文档格式和编辑操作。'],
      'office.compose': ['编排文档内容', '组织文档的文字、图片及其他内容。'],
      'office.confirm': ['确认文档修改方案', '确认待处理的文档修改方案，沿用原有确认权限。'],
      'office.create': ['新建办公文档', '创建文档、表格或演示文稿。'],
      'office.export': ['导出办公文档', '将文档导出为支持的文件格式。'],
      'office.generatepage': ['生成幻灯片', '根据已保存的演示大纲生成一页幻灯片。'],
      'office.inspect': ['读取文档内容与结构', '查看文档正文、表格、页面和选中范围。'],
      'office.listproposals': ['查看文档修改方案', '查阅文档待确认的修改建议。'],
      'office.open': ['打开办公文档', '打开你有权访问的文档以便查看或处理。'],
      'office.propose': ['提出文档修改方案', '准备文档修改建议，供后续确认和处理。'],
      'office.reject': ['拒绝文档修改方案', '拒绝尚未应用的文档修改建议。'],
      'office.render': ['预览文档页面', '生成文档的页面预览，查看版式与内容。'],
      'office.startgeneration': ['开始生成演示文稿', '根据确定的大纲启动演示文稿生成。'],
      'office.transact': ['编辑办公文档', '按指定范围修改文档，保留版本与冲突检查。'],
      'office.undo': ['撤销文档修改', '撤销符合条件的文档修改。'],
      'office.updateoutline': ['调整演示大纲', '更新演示大纲，保留已完成的幻灯片。']
    },
    en: {
      'office.use': [
        'Work with documents',
        'Read and edit authorized documents and selections in this conversation.'
      ],
      'office.capabilities': [
        'Inspect document capabilities',
        'Read supported formats and editing operations.'
      ],
      'office.compose': [
        'Compose document content',
        'Organize text, images and other document content.'
      ],
      'office.confirm': [
        'Confirm a document proposal',
        'Confirm a pending proposal under existing authorization checks.'
      ],
      'office.create': [
        'Create an Office document',
        'Create a document, spreadsheet or presentation.'
      ],
      'office.export': ['Export a document', 'Export a document in a supported format.'],
      'office.generatepage': [
        'Generate a presentation slide',
        'Generate one slide from the saved presentation outline.'
      ],
      'office.inspect': [
        'Inspect document content and structure',
        'Read document text, tables, pages and selections.'
      ],
      'office.listproposals': [
        'List document proposals',
        'Read pending document change proposals.'
      ],
      'office.open': ['Open a document', 'Open an authorized document for reading or editing.'],
      'office.propose': [
        'Propose document changes',
        'Prepare a document change proposal for confirmation.'
      ],
      'office.reject': ['Reject document changes', 'Reject a proposal that has not been applied.'],
      'office.render': [
        'Preview document pages',
        'Render page previews to inspect layout and content.'
      ],
      'office.startgeneration': [
        'Start presentation generation',
        'Start a presentation from its confirmed outline.'
      ],
      'office.transact': [
        'Edit a document',
        'Edit the specified scope with version and conflict checks.'
      ],
      'office.undo': ['Undo document changes', 'Undo eligible document changes.'],
      'office.updateoutline': [
        'Update presentation outline',
        'Update the presentation outline without rewriting completed slides.'
      ]
    }
  } satisfies ToolCatalogContribution
};
