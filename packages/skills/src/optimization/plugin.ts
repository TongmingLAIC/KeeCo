import { Service, type Context, type Plugin } from '@keeco/cordis';
import { AkoService, type AkoServiceOptions } from './service.js';

declare module '@keeco/cordis' {
  interface Context {
    skills: SkillsHost;
  }
}

/** A trusted Cordis service. The database and model port are borrowed. */
export class SkillsHost extends Service {
  readonly service: AkoService;
  readonly authoring: AkoServiceOptions['skills'];
  private readonly operations = new Set<Promise<unknown>>();
  private closing = false;
  private closePromise: Promise<void> | null = null;
  released = false;

  constructor(ctx: Context, options: AkoServiceOptions) {
    super(ctx, 'skills');
    this.service = new AkoService(options);
    this.authoring = options.skills;
  }

  enter<T>(call: (service: AkoService) => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('AKO service is closing'));
    const operation = Promise.resolve().then(() => call(this.service));
    this.operations.add(operation);
    void operation.finally(() => this.operations.delete(operation)).catch(() => {});
    return operation;
  }

  close(): Promise<void> {
    this.closing = true;
    this.closePromise ??= (async () => {
      await Promise.allSettled([...this.operations]);
      this.released = true;
    })();
    return this.closePromise;
  }
}

export function createSkillsPlugin(options: AkoServiceOptions): Plugin.Object {
  return {
    name: 'keeco-skills',
    apply(ctx) {
      const host = new SkillsHost(ctx, options);
      ctx.effect(() => () => host.close(), 'keeco-skills-service');
    }
  };
}
