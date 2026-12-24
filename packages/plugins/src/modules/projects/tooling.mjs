export default {
  async 'catalog.projects'() {
    const { projectContextTools, projectManagementTools } = await import('@keeco/plugins/projects');
    return {
      tools: [...projectContextTools(() => null), ...projectManagementTools(() => undefined)]
    };
  }
};
