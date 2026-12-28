import { Service, type Context, type Plugin } from '@keeco/cordis';
import {
  IsolatedProcessTarget,
  OpenSandboxExecutionTarget,
  type OpenSandboxOptions
} from '@keeco/agent-runtime';

export type SandboxPluginOptions =
  | { provider: 'opensandbox'; options: OpenSandboxOptions }
  | {
      provider: 'isolated-process';
      options: ConstructorParameters<typeof IsolatedProcessTarget>[0];
    };

declare module '@keeco/cordis' {
  interface Context {
    sandbox: SandboxHost;
  }
}

/** Cordis owns the provider and its resources. The normal Agent Runtime
 * consumes this target; debug sessions do not get a separate execution path. */
export class SandboxHost extends Service {
  readonly target: OpenSandboxExecutionTarget | IsolatedProcessTarget;
  private starting: Promise<void> | undefined;
  private closing: Promise<void> | undefined;

  constructor(ctx: Context, options: SandboxPluginOptions) {
    super(ctx, 'sandbox');
    this.target =
      options.provider === 'opensandbox'
        ? new OpenSandboxExecutionTarget(options.options)
        : new IsolatedProcessTarget(options.options);
  }

  start(): Promise<void> {
    if (this.closing) return Promise.reject(new Error('沙箱插件已关闭。'));
    this.starting ??=
      this.target instanceof OpenSandboxExecutionTarget
        ? this.target.initialize()
        : Promise.resolve();
    return this.starting;
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.starting?.catch(() => undefined);
      await this.target.close();
    })();
    return this.closing;
  }
}

export function createSandboxPlugin(options: SandboxPluginOptions): Plugin.Object {
  return {
    name: 'keeco-sandbox',
    apply(ctx) {
      const host = new SandboxHost(ctx, options);
      ctx.effect(() => () => host.close(), 'sandbox');
    }
  };
}
