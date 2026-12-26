export type { KeeHomeSession } from '@keeco/shared/pluginUI/keePanel';

/**
 * The resident KeeBot agent's home session: the one protected conversation
 * that carries every KeeBot exchange. Consumers route to it (dedicated window,
 * sidebar filtering, @-handoff) instead of ever creating a second one.
 */
export { useKeeHomeSession } from '@keeco/shared/pluginUI/sessionKeeHome';
