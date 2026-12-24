export default {
  async 'computer.control'() {
    const { ComputerUseService } = await import('@keeco/computer-use');
    const { CuaDriverCliClient, CuaProvider, verifyDriverInstallation } =
      await import('@keeco/computer-use-cua');
    return { ComputerUseService, CuaDriverCliClient, CuaProvider, verifyDriverInstallation };
  }
};
