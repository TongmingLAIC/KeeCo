export default {
  value: {
    '@keeco/plugins/speech/client/api/asrSettings': () =>
      import('@keeco/plugins/speech/client/api/asrSettings'),
    '@keeco/plugins/speech/client/hooks/settings': () =>
      import('@keeco/plugins/speech/client/hooks/settings')
  }
};
