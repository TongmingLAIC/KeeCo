export default {
  'catalog.appweave': () => ({
    manifest: new URL(import.meta.resolve('@keeco/plugins/appweave/package.json'))
  })
};
