export default {
  value: {
    '@keeco/plugins/feishu/client': async () => ({
      FeishuChannelPermissions: (await import('@keeco/plugins/feishu/client'))
        .FeishuChannelPermissions
    })
  }
};
