import { useContext, useMemo, useSyncExternalStore } from 'react';
import { AuthContext } from './auth/AuthContext';
import {
  browserHomeAddress,
  browserSearchEngines,
  type AddressSearchEngine
} from './browserAddress';

export interface BrowserPreferences {
  searchEngine: AddressSearchEngine;
  fullAddress: boolean;
  newTabPage: 'search' | 'blank';
  showHomeButton: boolean;
  homeAddress: string;
  viewMode: 'fit' | 'original';
  showAgentPointer: boolean;
  showAgentActivity: boolean;
}

export const defaultBrowserPreferences: Readonly<BrowserPreferences> = {
  searchEngine: 'Google',
  fullAddress: false,
  newTabPage: 'search',
  showHomeButton: false,
  homeAddress: '',
  viewMode: 'fit',
  showAgentPointer: true,
  showAgentActivity: true
};
const changed = 'keeco:browser-preferences';

function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener('storage', listener);
  };
}

function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parse(raw: string | null): BrowserPreferences {
  try {
    const value = raw ? JSON.parse(raw) : null;
    return {
      searchEngine: browserSearchEngines.includes(value?.searchEngine)
        ? value.searchEngine
        : 'Google',
      fullAddress: value?.fullAddress === true,
      newTabPage: value?.newTabPage === 'blank' ? 'blank' : 'search',
      showHomeButton: value?.showHomeButton === true,
      homeAddress:
        typeof value?.homeAddress === 'string' ? (browserHomeAddress(value.homeAddress) ?? '') : '',
      viewMode: value?.viewMode === 'original' ? 'original' : 'fit',
      showAgentPointer: value?.showAgentPointer !== false,
      showAgentActivity: value?.showAgentActivity !== false
    };
  } catch {
    return defaultBrowserPreferences;
  }
}

export function useBrowserPreferences() {
  const user = useContext(AuthContext)?.user;
  const key =
    'keeco.browser.preferences.v1:' + (user?.accountId ?? user?.ownerId ?? user?.id ?? 'guest');
  const raw = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null
  );
  const preferences = useMemo(() => parse(raw), [raw]);
  function update(change: Partial<BrowserPreferences>) {
    try {
      localStorage.setItem(key, JSON.stringify({ ...parse(read(key)), ...change }));
      window.dispatchEvent(new Event(changed));
      return true;
    } catch {
      return false;
    }
  }
  return { preferences, update };
}
