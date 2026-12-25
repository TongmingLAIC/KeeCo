export default {
  async 'catalog.session-management'() {
    const { sessionManagementTools } = await import('@keeco/plugins/session-management');
    return { tools: sessionManagementTools(() => undefined) };
  }
};
