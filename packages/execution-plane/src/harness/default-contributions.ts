import type { Context, Plugin } from '@keeco/cordis';

type Registration = (ctx: Context) => () => void;

/** Declarations survive reload. Only the mounted default fiber owns their live effects. */
export class DefaultGenerationContributions {
  private readonly declarations = new Set<Registration>();
  private live?: {
    mount: (register: Registration) => void;
    remove: (register: Registration) => void;
  };

  readonly plugin: Plugin.Object;
  constructor(service: 'tools' | 'systemPrompt' | 'decision' | 'llm') {
    this.plugin = {
      name: `keeco-default-${service}-contributions`,
      inject: [service],
      apply: (ctx) => this.attach(ctx)
    };
  }

  private attach(ctx: Context) {
    if (this.live) throw new Error('默认代次能力已挂载。');
    const handles = new Map<Registration, () => void>();
    const live = {
      mount(register: Registration) {
        if (!handles.has(register)) {
          handles.set(
            register,
            ctx.effect(() => register(ctx), 'default generation contribution')
          );
        }
      },
      remove(register: Registration) {
        handles.get(register)?.();
        handles.delete(register);
      }
    };
    this.live = live;
    ctx.effect(
      () => () => {
        if (this.live === live) delete this.live;
      },
      'detach default generation capabilities'
    );
    for (const register of this.declarations) live.mount(register);
  }

  add(register: Registration): () => void {
    this.live?.mount(register);
    this.declarations.add(register);
    return () => {
      this.live?.remove(register);
      this.declarations.delete(register);
    };
  }
}
