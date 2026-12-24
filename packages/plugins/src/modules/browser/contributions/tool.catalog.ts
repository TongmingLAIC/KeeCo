import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 200,
  value: {
    module: 'browser',
    entrypoint: '@keeco/plugins/browser',
    owner: 'packages/plugins/src/modules/browser',
    status: 'migrated',
    providerNames: { 浏览器: 'Browser' },
    groups: [
      {
        provider: { id: 'browser-use', name: '浏览器' },
        domain: '浏览器',
        capabilities: [
          'browser.open',
          'browser.tabs',
          'browser.observe',
          'browser.act',
          'browser.wait',
          'browser.read',
          'browser.files',
          'browser.upload',
          'browser.diagnostics',
          'browser.close'
        ]
      }
    ]
  } satisfies ToolCatalogContribution
};
