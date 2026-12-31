import { Service, type Context, type Plugin } from '@keeco/cordis';
import { McpClientRuntime, type McpRuntimeDeps } from './service.js';
export class McpRuntimeService extends Service {
  readonly client: McpClientRuntime;
  constructor(ctx: Context, deps: McpRuntimeDeps) {
    super(ctx, 'mcpRuntime');
    this.client = new McpClientRuntime(deps);
  }
  close() {
    return this.client.close();
  }
}
declare module '@keeco/cordis' {
  interface Context {
    mcpRuntime: McpRuntimeService;
  }
}
export function defineMcpRuntimePlugin(deps: McpRuntimeDeps): Plugin.Object<void> {
  if (!deps.authority || !deps.credentials || !deps.store)
    throw new Error('MCP 运行时需要授权方、凭据和意图存储');
  return {
    name: 'keeco-protocol-mcp',
    apply(ctx) {
      const service = new McpRuntimeService(ctx, deps);
      ctx.effect(() => () => service.close(), 'mcp-runtime-resources');
    }
  };
}
