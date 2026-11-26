import { appweaveSessionPolicy } from '../modules/appweave/session-policy.js';
import type {
  LocalPluginContributionFactory,
  LocalPluginHostPorts
} from './local-host-contracts.js';

/** The shipped profile selects implementations; API hosts consume the common contribution contract. */
const shippedLocalContributions: readonly LocalPluginContributionFactory[] = [];

export function createLocalPluginContributions(
  ports: LocalPluginHostPorts,
  factories: readonly LocalPluginContributionFactory[] = shippedLocalContributions
) {
  const contributions = factories.map((create) => create(ports));
  const ids = new Set<string>();
  for (const contribution of contributions) {
    if (ids.has(contribution.id)) throw new Error('duplicate_local_plugin_contribution');
    ids.add(contribution.id);
  }
  return contributions;
}

export function sessionPluginSelectionPolicy(packageKey: string) {
  return appweaveSessionPolicy(packageKey);
}
