import { systemDestinations } from '@keeco/plugins/composition/system-ui';
import type { MobileDraftDestination } from '@keeco/contracts/mobile-device';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';

const destinations = new Map<string, string>(Object.entries(systemDestinations));

const draftEntries = new Map<string, MobileDraftDestination>([
  ['draftPhoto', 'photo'],
  ['draftPhotos', 'photos'],
  ['draftFile', 'file']
]);

// The native launcher retries until an authenticated root accepts its fixed destination.
export function listenForMobileSystemEntry(
  navigate: (path: string) => void,
  openDraft?: (destination: MobileDraftDestination) => boolean
) {
  const open = (event: Event) => {
    if (!(event instanceof CustomEvent) || !event.cancelable || event.defaultPrevented) return;
    const draft = draftEntries.get(event.detail);
    if (draft) {
      if (openDraft?.(draft)) event.preventDefault();
      return;
    }
    const plugin = destinations.get(event.detail);
    if (plugin) navigate(capabilityHref(new URLSearchParams(), { plugin }, marketPluginsPath));
    else if (event.detail === 'permissions') navigate('/settings/device-data');
    else return;
    event.preventDefault();
  };
  window.addEventListener('keeco:system-entry', open);
  return () => window.removeEventListener('keeco:system-entry', open);
}
