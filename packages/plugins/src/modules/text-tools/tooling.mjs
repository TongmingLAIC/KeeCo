export default {
  async 'trial.normalization'() {
    const { textPackageFiles, textPackageRegistration } =
      await import('@keeco/plugins/composition/bindings/native.normalization');
    return { textPackageFiles, textPackageRegistration };
  }
};
