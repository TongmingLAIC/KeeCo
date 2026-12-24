import { z } from 'zod';
import type { Fiber } from '@keeco/cordis';
import type { RunRecord } from '@keeco/agent-runtime';
import type { Principal, SessionActivityAction } from '@keeco/contracts';
import { KernelRefusal, type KernelInstallation, type KernelPort } from '@keeco/harness/kernel';
import { declaredTool } from '@keeco/harness/portable';
import type { Tools } from '@keeco/kernel-api';

/** What a host's tool registry receives. Structurally one of its own tool contributions. */
export interface KernelTool {
  readonly id: string;
  readonly description: string;
  readonly schema: z.ZodObject;
  readonly outputSchema?: z.ZodObject;
  readonly sideEffect: 'none' | 'idempotent' | 'external-unknown';
  readonly parallelRead: false;
  readonly activity?: SessionActivityAction;
  readonly lifecycle: { readonly active: boolean; onDispose(dispose: () => void): () => void };
  run(input: unknown, run: RunRecord, signal: AbortSignal): Promise<Record<string, unknown>>;
}
export interface KernelToolTarget {
  /** Withdraws each tool when its lifecycle ends. */
  registerOwnedContributions(tools: readonly KernelTool[]): void;
  /** The run's principal as the host can prove it now, or null. */
  principalOf(runId: string): Promise<Principal | null>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The `tools` capability of a host composition. Tools bound before the host's registry exists wait for it. */
export class KernelTools implements KernelPort<'tools'> {
  private readonly bound = new Map<
    KernelTool,
    { owner: Fiber; declared: ReturnType<typeof declaredTool> }
  >();
  private target: KernelToolTarget | undefined;

  connect(target: KernelToolTarget): void {
    if (this.target) throw new Error('kernel tools are already connected');
    if (this.bound.size) target.registerOwnedContributions([...this.bound.keys()]);
    this.target = target;
  }

  async principalOf(runId: string): Promise<Principal | null> {
    return this.target ? this.target.principalOf(runId) : null;
  }

  open({ entry, calls }: KernelInstallation): Tools {
    return {
      bind: (id, handler) => {
        const declared = declaredTool(entry.fiber, id);
        if (declared.permissions.length)
          throw new KernelRefusal(
            'unavailable',
            `${id}: this host cannot grant the permissions the tool declares`
          );
        const output = z.fromJSONSchema(declared.output as never);
        const releases = new Set<() => void>();
        const tool: KernelTool & { lifecycle: { active: boolean } } = {
          id,
          description: declared.description,
          schema: z.fromJSONSchema(declared.input as never) as z.ZodObject,
          ...(output instanceof z.ZodObject ? { outputSchema: output } : {}),
          sideEffect: declared.effect,
          parallelRead: false,
          ...(declared.activity ? { activity: declared.activity } : {}),
          lifecycle: {
            active: true,
            onDispose(dispose) {
              releases.add(dispose);
              return () => releases.delete(dispose);
            }
          },
          run: async (input, run, signal) => {
            const principal = await this.principalOf(run.id);
            if (!principal)
              throw new KernelRefusal('denied', 'The run no longer has a valid principal.');
            const result = await calls.run(
              { principal, origin: 'agent', signal },
              (call) => handler(input, call),
              {
                requestResource: async () => {
                  throw new KernelRefusal('denied', 'This tool declares no such permission.');
                }
              }
            );
            const value = output.parse(result);
            return isObject(value) ? value : { value };
          }
        };
        return entry.effect(() => {
          if ([...this.bound.keys()].some((other) => other.id === id))
            throw new Error(`tool ${id} is already bound`);
          this.target?.registerOwnedContributions([tool]);
          this.bound.set(tool, { owner: entry.fiber, declared });
          return () => {
            tool.lifecycle.active = false;
            this.bound.delete(tool);
            for (const release of [...releases]) release();
          };
        }, `kernel tool ${id}`);
      }
    };
  }

  pluginToolContracts(owners: ReadonlySet<Fiber>) {
    return [...this.bound.values()]
      .filter(({ owner }) => owners.has(owner))
      .map(({ owner, declared }) => ({
        id: declared.id,
        entry: owner.entry?.options.id,
        input: declared.input,
        output: declared.output,
        effect: declared.effect,
        permissions: declared.permissions
      }));
  }
}
