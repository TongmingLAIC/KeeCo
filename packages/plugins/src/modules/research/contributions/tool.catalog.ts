import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 220,
  value: {
    module: 'research',
    entrypoint: '@keeco/plugins/research',
    owner: 'packages/plugins/src/modules/research',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/research', name: '研究' },
        domain: '研究',
        capabilities: ['research.fetch', 'report.html']
      }
    ],
    zh: {
      'research.fetch': ['收集研究资料', '读取研究所需的网页资料，为分析提供来源依据。'],
      'report.html': ['生成网页报告', '把研究结果整理为可查看的网页报告。']
    },
    en: {
      'research.fetch': ['Collect research sources', 'Read web sources for research and analysis.'],
      'report.html': [
        'Create an HTML report',
        'Present research findings as a readable web report.'
      ]
    }
  } satisfies ToolCatalogContribution
};
