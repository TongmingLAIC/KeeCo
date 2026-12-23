import providers, {
  type ManagementProvider,
  type ManagementHost
} from './bindings/workspace.management.js';

if (providers.length > 1) throw new Error('ambiguous_workspace_management');
const provider: ManagementProvider | undefined = providers[0];

export function workspaceManagement(options: ManagementHost) {
  return provider ? { management: provider.create(options) } : {};
}
