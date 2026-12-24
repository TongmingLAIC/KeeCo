/** Public lifecycle failure; no package internals or loader diagnostics leave this boundary. */
export class PluginUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'plugin_unavailable';
  readonly pluginPublicMessage: string;
  constructor(label = '插件') {
    super('plugin_unavailable');
    this.pluginPublicMessage = `${label}暂不可用，请在插件中心查看状态。`;
  }
}
