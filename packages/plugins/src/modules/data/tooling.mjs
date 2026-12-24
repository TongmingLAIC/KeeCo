export default {
  async 'data.navigation'() {
    const { UnifiedDataStore, textDigest } = await import('@keeco/plugins/data');
    return { UnifiedDataStore, textDigest };
  },
  'catalog.data': () => ({
    manifest: new URL(import.meta.resolve('@keeco/plugins/data/package.json'))
  })
};
