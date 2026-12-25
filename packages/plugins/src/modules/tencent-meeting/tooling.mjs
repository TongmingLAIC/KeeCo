export default {
  async 'meeting.tencent-cli'() {
    const { createTencentCliDriver } =
      await import('../../../dist/modules/tencent-meeting/host/tencent-cli-driver.js');
    return { createTencentCliDriver };
  }
};
