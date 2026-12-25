import { z } from 'zod';
import type { Fiber } from '@keeco/cordis';
import { bindAccountTool } from './kernel-connections.js';
import type { RunRecord } from '@keeco/agent-runtime';
import type {
  NativeToolDispatchReference,
  PlanReadDispatchReference,
  Principal,
  SessionActivityAction
} from '@keeco/contracts';
import {
  KernelRefusal,
  type CallSource,
  type KernelInstallation,
  type KernelPort
} from '@keeco/harness/kernel';
import { declaredTool } from '@keeco/harness/portable';
import { newEntityId } from '@keeco/ids';
import type { ToolCall, Tools } from '@keeco/kernel-api';
import { pluginOf } from './kernel-admission.js';
import type { Installations, ShippedTool } from './kernel-shipped.js';

/** What the host's run ledger holds about the call that a tool serves. */
export interface KernelToolDispatch {
  readonly callId: string;
  readonly native?: NativeToolDispatchReference;
  /** Set in place of `native` for a read of a session plan. */
  readonly planRead?: PlanReadDispatchReference;
}
/** What a host's tool registry receives. Structurally one of its own tool contributions. */
export interface KernelTool extends Omit<ShippedTool, 'outputSchema'> {
  readonly outputSchema?: z.ZodObject;
  readonly parallelRead: boolean;
  readonly activity?: SessionActivityAction;
  readonly lifecycle: { readonly active: boolean; onDispose(dispose: () => void): () => void };
  run(
    input: unknown,
    run: RunRecord,
    signal?: AbortSignal,
    dispatch?: KernelToolDispatch
  ): Promise<Record<string, unknown>>;
}
export interface KernelToolTarget {
  /** Withdraws each tool when its lifecycle ends. */
  registerOwnedContributions(tools: readonly KernelTool[]): void;
  /** The run's principal as the host can prove it now, or null. */
  principalOf(runId: string): Promise<Principal | null>;
  /**
   * An agent's call to a shipped tool as the ledger proves it now, with the evidence the host's
   * admission verifies again. Needed only where the release ships tools.
   */
  proved?(
    run: RunRecord,
    tool: string,
    input: Record<string, unknown>,
    reference: NativeToolDispatchReference | PlanReadDispatchReference
  ): Promise<CallSource>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const result = (value: unknown) => (isObject(value) ? value : { value });
const callOf = (run: RunRecord, dispatch: KernelToolDispatch | undefined) => ({
  key: `${run.id}:${dispatch?.callId ?? newEntityId()}`,
  requestResource: async (): Promise<never> => {
    throw new KernelRefusal('denied', 'This tool declares no such permission.');
  }
});

type Handler = (input: unknown, call: ToolCall) => unknown;

/** The `tools` capability of a host composition. Tools bound before the host's registry exists wait for it. */
export class KernelTools implements KernelPort<'tools'> {
  private readonly bound = new Map<
    KernelTool,
    { owner: Fiber; declared: ReturnType<typeof declaredTool> }
  >();
  private readonly serving = new Map<string, Handler>();
  private target: KernelToolTarget | undefined;
  constructor(
    private readonly installations: Installations,
    /** Whether this host can serve the tool. Read when the registry connects. */
    readonly offered: (tool: ShippedTool) => boolean = () => true
  ) {}

  connect(target: KernelToolTarget): void {
    if (this.target) throw new Error('kernel tools are already connected');
    const shipped = this.installations.shipped.flatMap(({ packageKey, tools = [] }) =>
      tools.filter((tool) => this.offered(tool)).map((tool) => this.shippedTool(packageKey, tool))
    );
    if (shipped.length && !target.proved)
      throw new Error('this host cannot prove the calls to its shipped tools');
    const tools = [...shipped, ...this.bound.keys()];
    if (tools.length) target.registerOwnedContributions(tools);
    this.target = target;
  }

  async principalOf(runId: string): Promise<Principal | null> {
    return this.target ? this.target.principalOf(runId) : null;
  }

  /** Listed before its plugin runs, and served by the handler the plugin binds. */
  private shippedTool(plugin: string, tool: ShippedTool): KernelTool {
    const reads = tool.sideEffect === 'none';
    return {
      ...tool,
      parallelRead: tool.parallelRead ?? false,
      lifecycle: { active: true, onDispose: () => () => {} },
      run: async (raw, run, signal, dispatch) => {
        const input = tool.schema.parse(raw);
        const reference = dispatch?.native ?? (reads ? dispatch?.planRead : undefined);
        if (
          !reference ||
          reference.runId !== run.id ||
          reference.callId !== `tool:${dispatch?.callId}`
        )
          throw new Error('application_native_dispatch_required');
        const prove = () => {
          signal?.throwIfAborted();
          return this.target!.proved!(run, tool.id, input, reference);
        };
        const source = await prove();
        const { calls } = await this.installations.enter(plugin);
        const handler = this.serving.get(tool.id);
        if (!handler) throw new KernelRefusal('unavailable', `${tool.id} has no handler`);
        const value = await calls.run(
          { ...source, permission: tool.id, ...(signal ? { signal } : {}) },
          (call) => handler(input, call),
          callOf(run, dispatch)
        );
        // A write is held to its proof where it commits; a read has to hold to it here.
        if (reads) await prove();
        return result(value);
      }
    };
  }

  open(installation: KernelInstallation): Tools {
    const { entry, calls } = installation;
    return {
      bind: (id, handler) => {
        const release = this.installations.release(pluginOf(installation));
        if (release?.tools?.some((tool) => tool.id === id))
          return entry.effect(() => {
            if (this.serving.has(id)) throw new Error(`tool ${id} is already bound`);
            this.serving.set(id, handler);
            return () => this.serving.delete(id);
          }, `kernel tool ${id}`);
        const account = bindAccountTool(installation, id, handler);
        if (account) return account;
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
          run: async (input, run, signal, dispatch) => {
            const principal = await this.principalOf(run.id);
            if (!principal)
              throw new KernelRefusal('denied', 'The run no longer has a valid principal.');
            const value = await calls.run(
              { principal, origin: 'agent', ...(signal ? { signal } : {}) },
              (call) => handler(input, call),
              callOf(run, dispatch)
            );
            return result(output.parse(value));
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
