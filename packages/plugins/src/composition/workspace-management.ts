import providers, { type ManagementTools } from './bindings/workspace.management-tools.js';
import type { ManagementPort } from './slots/workspace.management.js';

export type { ManagementPort };
if (providers.length > 1) throw new Error('ambiguous_workspace_management_tools');
const provider = (providers as readonly ManagementTools[])[0];
export function workManagementSpecsFor(domain: string) {
  return provider?.specs(domain) ?? [];
}
export function workManagementToolsFor(domain: string, resolve: () => ManagementPort | undefined) {
  return provider?.tools(domain, resolve) ?? [];
}
