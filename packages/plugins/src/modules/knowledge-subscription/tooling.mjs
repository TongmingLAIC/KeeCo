export default {
  'catalog.knowledge-subscription': () => ({
    manifest: new URL(import.meta.resolve('@keeco/plugins/knowledge-subscription/package.json'))
  })
};
