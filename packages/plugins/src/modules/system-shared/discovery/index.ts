export { planDeviceRequest } from './plan.js';
export { checkRequestedName } from './contributions.js';
export { readTarget } from './reads.js';
import { manualEntries, indirectEntries, referenceLookups } from './handoffs.js';
import { mapOpen, mapLookup, mapRoute, locationRead, localWeather } from './maps.js';
import { musicLibrary, playbackReads, playbackChanges } from './media.js';
import { photoLibraryReads, photoSave } from './selection.js';

const explicitEntries = new Set([
  ...referenceLookups,
  ...manualEntries,
  ...indirectEntries,
  ...photoLibraryReads,
  photoSave,
  mapOpen,
  mapLookup,
  mapRoute,
  locationRead,
  localWeather,
  musicLibrary,
  ...playbackReads,
  ...playbackChanges
]);

export function needsExplicitRequest(tool: string) {
  return explicitEntries.has(tool);
}
