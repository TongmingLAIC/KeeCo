import { useContext, useState } from 'react';
import { SessionPptToolbarScope } from './officeViewState';
import type { OfficePptToolbarMode } from './OfficePptToolbarMode';

type Preference = { hidden: boolean; mode: OfficePptToolbarMode };
const keyOf = (scope: string) => `keeco.session-ppt-toolbar.v1:${scope}`;

function read(scope?: string): Preference {
  const initial: Preference = { hidden: scope !== undefined, mode: 'professional' };
  if (scope === undefined) return initial;
  try {
    const value = JSON.parse(localStorage.getItem(keyOf(scope)) ?? 'null');
    return typeof value?.hidden === 'boolean' &&
      (value.mode === 'compact' || value.mode === 'professional')
      ? { hidden: value.hidden, mode: value.mode }
      : initial;
  } catch {
    return initial;
  }
}

export function useOfficePptToolbarPreference() {
  const scope = useContext(SessionPptToolbarScope);
  const [state, setState] = useState(() => ({ scope, value: read(scope) }));
  if (state.scope !== scope) setState({ scope, value: read(scope) });
  const update = (change: Partial<Preference>) => {
    const value = { ...(state.scope === scope ? state.value : read(scope)), ...change };
    setState({ scope, value });
    if (scope !== undefined) {
      try {
        localStorage.setItem(keyOf(scope), JSON.stringify(value));
      } catch {
        // Keep this editor usable when browser storage is unavailable.
      }
    }
  };
  return {
    toolbarHidden: state.value.hidden,
    toolbarMode: state.value.mode,
    setToolbarHidden: (hidden: boolean) => update({ hidden }),
    setToolbarMode: (mode: OfficePptToolbarMode) => update({ mode })
  };
}
