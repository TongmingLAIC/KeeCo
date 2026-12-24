export default {
  async 'feishu.coverage'() {
    const { mobileInboxReads } = await import('./mobile-inbox.ts');
    const { mobileOfficeReads } = await import('./mobile-office.ts');
    const { apply } = await import('./dsh/index.js');
    const { catalogByName, catalogRoutes } = await import('./provider/catalog.ts');
    const { feishuMcpTools } = await import('./provider/mcp-tools.ts');
    return {
      mobileInboxReads,
      mobileOfficeReads,
      apply,
      catalogByName,
      catalogRoutes,
      feishuMcpTools
    };
  },
  async 'feishu.api'() {
    const { createFeishuApi } = await import('@keeco/plugins/feishu');
    return { createFeishuApi };
  },
  async 'catalog.feishu'() {
    const { createFeishuDomainReaders } = await import('@keeco/plugins/builtin/connectors/feishu');
    return {
      connectors: createFeishuDomainReaders({ identity: 'user', dataClasses: ['personal-read'] })
    };
  }
};
