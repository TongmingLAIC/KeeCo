export default {
  async 'repository.push'() {
    const { repositoryPushArguments, NativeRepositoryPushTransport } =
      await import('@keeco/plugins/project-files');
    return { repositoryPushArguments, NativeRepositoryPushTransport };
  }
};
