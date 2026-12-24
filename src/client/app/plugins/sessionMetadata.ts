import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
const listeners = discoverContributions<() => void>(
  'session.refreshGroups',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.refreshGroups.ts',
    { eager: true, import: 'default' }
  )
);

export function refreshSessionGroups() {
  for (const refresh of listeners) refresh();
}

export function announceSessionMetadataChanged(sessionId: string) {
  refreshSessionGroups();
  window.dispatchEvent(
    new CustomEvent('keeco-session-metadata-changed', { detail: { sessionId } })
  );
}
