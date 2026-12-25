import { runtimeHostPlatform, probePlatformIsolation } from '@keeco/agent-runtime';
import { isNativeAcpProvider } from './native-acp-config.js';

/**
 * Binding-time platform gate: the same delegation rule scan() uses for
 * `supported`, minus installed/disabled state, which status and
 * capabilityAvailability keep reporting. Where this returns false, run is
 * not offered to sessions at all; status stays as the self-diagnosis entry.
 * Lives outside discovery.ts so release bundles can gate bindings without
 * sealing the whole host catalog into their graph.
 */
export function externalAgentDelegationPlatformSupported(provider: string): boolean {
  if (isNativeAcpProvider(provider)) return runtimeHostPlatform() === 'darwin';
  if (['opencode', 'zcode', 'workbuddy'].includes(provider))
    return probePlatformIsolation().osIsolation;
  return runtimeHostPlatform() !== 'win32';
}
