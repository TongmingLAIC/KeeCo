import type { Plugin } from '@keeco/cordis';
import type { Principal } from '@keeco/contracts';
import { isKernelPlugin, KernelRefusal, type KernelPorts } from '@keeco/harness/kernel';
import type { NativeRunResolver } from './native-tool-bridge.js';

/** Which run a session scope serves, and whom that run acts for right now. */
export interface SessionRunSource {
  readonly runFor: NativeRunResolver;
  readonly principalOf?: ((runId: string) => Promise<Principal | null>) | undefined;
  /** Set where the scope belongs to one run and has no agent of its own. */
  readonly runId?: string | undefined;
}

/** What a kernel plugin may request inside a session. */
export function sessionKernelPorts({ runFor, principalOf, runId }: SessionRunSource) {
  return {
    systemPrompt: {
      inject: ['systemPrompt'],
      open({ entry, calls }) {
        const prompt = entry.systemPrompt;
        return {
          section: ({ name, order, text }) =>
            prompt.section({ name, order, text, interpolate: false }),
          context: ({ name, order, text }) =>
            prompt.context({
              name,
              order,
              interpolate: false,
              async text(assembly) {
                const signal = assembly.signal ?? new AbortController().signal;
                const id =
                  runId ??
                  (assembly.agent && assembly.scope === assembly.agent
                    ? (
                        await runFor({
                          runtimeSessionId: String(assembly.agent.id),
                          signal,
                          toolName: name,
                          args: {},
                          callId: ''
                        })
                      ).id
                    : null);
                const principal = id ? await principalOf?.(id) : null;
                if (!principal)
                  throw new KernelRefusal('denied', 'The run no longer has a valid principal.');
                return calls.run({ principal, origin: 'agent', signal }, text);
              }
            })
        };
      }
    }
  } satisfies KernelPorts;
}

/** The services a session scope mounts for modules that still use Cordis services directly. */
const sessionServices = ['tools', 'systemPrompt', 'sessionCapabilities'];
const sessionCapabilities = Object.keys(
  sessionKernelPorts({ runFor: () => Promise.reject(new Error('session_run_unavailable')) })
);

/** The names a module's `inject` may use inside a session. */
export const offeredInSession = (plugin?: Plugin): readonly string[] =>
  plugin && isKernelPlugin(plugin) ? sessionCapabilities : sessionServices;
