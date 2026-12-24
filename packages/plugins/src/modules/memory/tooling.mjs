export default {
  async 'memory.hosted'() {
    const { createManagedMemoryEngine } = await import('@keeco/plugins/memory/host/server');
    return { createManagedMemoryEngine };
  },
  async 'memory.discovery'() {
    const { detectLocalLinkeeMem } = await import('@keeco/plugins/memory/host/local-client');
    const { configureLinkeeMemPlugin } = await import('@keeco/plugins/memory/host/offer');
    const { memoryRegistryContribution } = await import('@keeco/plugins/memory/host/registry');
    const { linkeeMemConnection } = await import('@keeco/plugins/memory/public');
    return {
      detectLocalLinkeeMem,
      configureLinkeeMemPlugin,
      memoryRegistryContribution,
      linkeeMemConnection
    };
  }
};
