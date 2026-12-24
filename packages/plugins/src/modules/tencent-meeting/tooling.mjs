export default {
  async 'meeting.tencent-cli'() {
    const { createTencentCliDriver } = await import('@keeco/plugins/tencent-meeting');
    return { createTencentCliDriver };
  }
};
