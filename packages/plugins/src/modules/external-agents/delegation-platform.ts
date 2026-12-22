import { probePlatformIsolation } from '@keeco/agent-runtime';
import { currentHostPlatform } from '@keeco/connections';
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
  const platform = currentHostPlatform();
  if (isNativeAcpProvider(provider)) return platform === 'darwin';
  if (['opencode', 'zcode', 'workbuddy'].includes(provider))
    return probePlatformIsolation().osIsolation;
  return platform !== 'win32';
}
