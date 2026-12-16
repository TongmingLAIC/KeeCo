import type { InteractionStore } from '@keeco/interaction-runtime';
import type { BrowserHumanPort } from '@keeco/plugins/browser';

export function routeInteractionHumanPort(
  store: InteractionStore,
  browserHuman: BrowserHumanPort | null,
  computerHuman: BrowserHumanPort | null
) {
  const humanFor = async (resourceId: string) => {
    const resource = await store.getResource(resourceId);
    const port = resource?.launchSpec.kind === 'computer' ? computerHuman : browserHuman;
    if (!port) throw new Error('Resource provider unavailable');
    return port;
  };
  return browserHuman || computerHuman
    ? {
        execute: async (input: Parameters<BrowserHumanPort['execute']>[0]) =>
          (await humanFor(input.controllerToken.resourceId)).execute(input),
        viewFacts: async (resourceId: string, accountId: string) =>
          (await humanFor(resourceId)).viewFacts(resourceId, accountId),
        observeFresh: async (resourceId: string) =>
          (await humanFor(resourceId)).observeFresh(resourceId),
        observeLive: async (resourceId: string, modes: readonly ('dom' | 'image')[]) =>
          (await humanFor(resourceId)).observeLive(resourceId, modes),
        currentTransformRevision: (resourceId: string) =>
          computerHuman?.currentTransformRevision(resourceId) ??
          browserHuman?.currentTransformRevision(resourceId) ??
          null
      }
    : null;
}
