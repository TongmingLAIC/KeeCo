import { sessionPresentations } from './sessionPresentations';
import type { SessionResources } from '@keeco/shared/pluginUI/sessionResources';

const resources: readonly SessionResources[] = sessionPresentations.flatMap(
  (plugin) => plugin.resources ?? []
);
export const scopeStoragePrefixes = resources.flatMap(
  (resource) => resource.scopeStoragePrefixes ?? []
);
export const generatedNotice: NonNullable<SessionResources['generatedNotice']> = (description) => {
  for (const resource of resources) {
    const notice = resource.generatedNotice?.(description);
    if (notice) return notice;
  }
};
