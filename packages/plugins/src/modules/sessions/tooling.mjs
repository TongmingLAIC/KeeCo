export default {
  async 'tools.search'() {
    const { searchToolCatalog } = await import('@keeco/plugins/sessions');
    return { searchToolCatalog };
  }
};
