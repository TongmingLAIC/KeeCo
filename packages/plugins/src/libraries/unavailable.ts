/** Public lifecycle failure; no package internals or loader diagnostics leave this boundary. */
export class PluginUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'plugin_unavailable';
  readonly pluginPublicMessage: string;
  constructor(label = '插件') {
    const message = `${label}暂不可用，请在插件中心查看状态。`;
    // A tool call shows this text to the model, which must not repeat the call unchanged.
    super(`plugin_unavailable: ${message}本次操作未执行，直接重试结果相同。`);
    this.pluginPublicMessage = message;
  }
}
