import core, { type CoreSessionTools } from './bindings/session.core.js';
import selections from './bindings/session.selection.js';
import factories from './bindings/local.plugin.js';
import type {
  LocalPluginContributionFactory,
  LocalPluginHostPorts
} from './local-host-contracts.js';

/** The shipped profile selects implementations; API hosts consume the common contribution contract. */
const shippedLocalContributions: readonly LocalPluginContributionFactory[] = factories;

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
  type Selection = { family: string; requiresExplicitSelection: boolean };
  const policies: readonly ((key: string) => Selection | undefined)[] = selections;
  let selected: Selection | undefined;
  for (const resolve of policies) {
    const policy = resolve(packageKey);
    if (!policy) continue;
    if (selected) throw new Error('Duplicate Session selection policy: ' + packageKey);
    selected = policy;
  }
  return selected;
}

const coreTools: CoreSessionTools[] = core.flat();
coreTools.sort((a, b) => a.order - b.order);
export function coreSessionToolIds(plans: boolean) {
  return [...new Set(coreTools.flatMap((group) => (group.plans && !plans ? [] : group.ids)))];
}
