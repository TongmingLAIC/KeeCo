export default {
  'catalog.klein': () => ({
    manifest: new URL(import.meta.resolve('@keeco/plugins/klein/package.json'))
  })
};
