import { createCapabilityIndex, type CapabilityDocument } from '@keeco/contracts';
import type { MobileDiscoveryCatalog } from '@keeco/plugins/composition/bindings/mobile.host';
import { mobileFeature, mobileProfiles } from './trusted-plugin-registry.js';
import { sessionToolEvidence, type RunRecord } from '@keeco/agent-runtime/portable';
import type { MobileHost } from '@keeco/plugins/composition/bindings/mobile.host';
import type { MobileDeviceDiscovery } from '@keeco/plugins/composition/bindings/mobile.runtime';
import { mobileDeviceDiscoveryPolicy } from './trusted-runtime.js';

export function assembleMobileDiscovery(
  policy: MobileDeviceDiscovery | undefined,
  profiles: readonly MobileHost[]
) {
  /** Rank only native actions in the current binding. Discovery never grants access. */
  function mobileDeviceDiscovery(prompt: string, context?: RunRecord['input']['sessionContext']) {
    const device = policy?.plan(prompt);
    const request = device?.request ?? prompt;
    const localSchedule = device?.localSchedule ?? false;
    const preferred = new Set<string>();
    const previous = () =>
      context ? sessionToolEvidence(context.sections).at(-1)?.tool : undefined;
    const plans = profiles.flatMap(({ connection }) => {
      const plan = connection?.discover?.(request, localSchedule, previous);
      return plan ? [plan] : [];
    });
    for (const plan of plans) for (const name of plan.preferred) preferred.add(name);
    if (device) for (const name of device.preferred) preferred.add(name);
    const accepts = (name: string) =>
      plans.every((plan) => plan.accepts(name)) &&
      (!name.startsWith('device.') || device?.accepts(name) === true);
    return {
      accepts,
      requestsRead(name: string, input: Record<string, unknown>, now: number) {
        return (
          preferred.has(name) && accepts(name) && device?.requestsRead(name, input, now) === true
        );
      },
      initial(candidates: CapabilityDocument[]) {
        const candidate = device?.candidates(candidates);
        const index = createCapabilityIndex(
          candidates.filter(
            ({ name }) =>
              accepts(name) &&
              plans.every((plan) => plan.initial(name)) &&
              (!candidate || candidate(name))
          )
        );
        const route = index.route(device?.rankText ?? prompt, {
          preset: [...preferred],
          minScore: 8,
          coverDistinctTerms: true,
          minOwnerShare: 0.5,
          topK: 5,
          maxTools: 3,
          maxBytes: 8192
        });
        return route.selected.map((tool) => tool.name);
      },
      search(query: string, available?: (name: string) => boolean) {
        return device?.search(query, accepts, available) ?? query;
      }
    };
  }

  /** An already loaded tool cannot turn this turn's direct request into a UI handoff. */
  function assertRequestedDeviceEntry(
    prompt: string,
    tool: string,
    args: Record<string, unknown>,
    context?: RunRecord['input']['sessionContext']
  ) {
    if (!policy && tool.startsWith('device.')) throw new Error('device_policy_unavailable');
    if (
      policy?.explicit(prompt, tool, args['name']) &&
      !mobileDeviceDiscovery(prompt, context).accepts(tool)
    )
      throw new Error('device_handoff_not_requested');
  }

  return { mobileDeviceDiscovery, assertRequestedDeviceEntry };
}
export const { mobileDeviceDiscovery, assertRequestedDeviceEntry } = assembleMobileDiscovery(
  mobileDeviceDiscoveryPolicy,
  [...mobileProfiles.values()]
);

export function mobileDiscoveryTool(
  authority: MobileDiscoveryCatalog,
  previous: ((runId: string) => Promise<string[]> | undefined) | undefined
): import('@keeco/plugins/catalog').BuiltinToolContribution {
  const provider = mobileFeature('sessionStorage');
  if (!provider) throw new Error('session_storage_unavailable');
  const base = provider.feature.discovery(
    {
      ...authority,
      filterDiscoverable(run, ids) {
        const names = ids.filter(
          mobileDeviceDiscovery(run.input.prompt, run.input.sessionContext).accepts
        );
        return authority.filterDiscoverable(run, names);
      }
    },
    previous
  );
  return {
    ...base,
    run(input, run, signal, dispatch) {
      const query = input['query'];
      if (typeof query === 'string' && !input['names'])
        input = {
          ...input,
          query: mobileDeviceDiscovery(run.input.prompt, run.input.sessionContext).search(
            query,
            (name) => run.binding?.tools.some((item) => item.capability === name) === true
          )
        };
      return base.run(input, run, signal, dispatch);
    }
  };
}
