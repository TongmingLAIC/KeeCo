import type { Context } from '@keeco/cordis';
import type { Principal } from '@keeco/contracts';
import { KernelRefusal, type KernelPort, type KernelPorts } from './kernel.js';

const published = new WeakMap<object, KernelPorts>();

/** A host adapter states what the plugins of this generation may request, before any is mounted. */
export function offerGenerationPorts(ctx: Context, ports: KernelPorts): void {
  published.set(ctx.root.fiber, ports);
}
export const generationPorts = (root: Context): KernelPorts => published.get(root.root.fiber) ?? {};

/** Binds to the generation's own tool registry. The principal is restored from the running Run. */
export function generationTools(
  principalOf: (runId: string) => Promise<Principal | null>
): KernelPort<'tools'> {
  return {
    inject: ['tools'],
    open: ({ entry, calls }) => ({
      bind: (id, handler) =>
        entry.tools.bind(id, async (input, execution) => {
          const authority = execution.authority;
          const principal = authority?.['runId'] ? await principalOf(authority['runId']) : null;
          if (
            principal?.kind !== 'agent-run' ||
            principal.scope.tenantId !== authority!['tenantId'] ||
            principal.scope.userId !== authority!['subjectId']
          )
            throw new KernelRefusal('denied', '该运行已没有有效主体。');
          return calls.run(
            { principal, origin: 'agent', signal: execution.signal },
            (call) => handler(input, call),
            {
              key: `${authority!['runId']}:${execution.callId}`,
              requestResource: async (index: number) => {
                if (!execution.requestResource)
                  throw new KernelRefusal('denied', '此工具未声明该权限。');
                return execution.requestResource(index);
              }
            }
          );
        })
    })
  };
}
