/**
 * The catalog renders inside a private router (the market main tab, the
 * settings main tab), so its own navigation cannot reach host surfaces like
 * /session. A bridge at the application router root consumes this event;
 * without the bridge (standalone hosts whose router owns /session directly)
 * the caller keeps its own navigation.
 */
export const hostNavigateEvent = 'keeco:host-navigate';

declare global {
  interface Window {
    __keecoHostNavigateBridge?: true;
  }
}

export function hostNavigate(to: string, state?: unknown): boolean {
  if (!window.__keecoHostNavigateBridge) return false;
  window.dispatchEvent(new CustomEvent(hostNavigateEvent, { detail: { to, state } }));
  return true;
}
