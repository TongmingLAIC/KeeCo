export default {
  async 'catalog.git'() {
    const { gitTools } = await import('@keeco/plugins/git');
    return { tools: gitTools(() => null) };
  }
};
