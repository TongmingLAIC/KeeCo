import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 230,
  value: {
    module: 'websearch',
    entrypoint: '@keeco/plugins/websearch',
    owner: 'packages/plugins/src/modules/websearch',
    status: 'migrated',
    providerNames: { 网页检索: 'Web search' },
    groups: [
      {
        provider: { id: '@keeco/websearch', name: '网页搜索' },
        domain: '网页',
        capabilities: ['web.search', 'web.fetch']
      }
    ],
    zh: {
      'web.search': ['搜索互联网', '按关键词查找公开网页与相关信息。'],
      'web.fetch': ['读取网页内容', '访问指定网页并提取可读取的正文内容。']
    },
    en: {
      'web.search': ['Search the web', 'Find public web pages and information by keyword.'],
      'web.fetch': ['Read a web page', 'Read the accessible content of a specified web page.']
    }
  } satisfies ToolCatalogContribution
};
