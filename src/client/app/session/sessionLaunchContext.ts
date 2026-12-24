import { pluginLaunchPrompt } from '../plugins/sessionOrigins';
import type { SessionPluginDraft } from '@keeco/shared/pluginUI/sessionComposerIntegration';

export function readPluginDraft(value: unknown): SessionPluginDraft | undefined {
  if (
    !value ||
    typeof value !== 'object' ||
    !('pluginId' in value) ||
    typeof value.pluginId !== 'string' ||
    !value.pluginId.trim() ||
    !('value' in value)
  )
    return;
  return { pluginId: value.pluginId, value: value.value };
}

/** Entry metadata produces an editable draft, never a second execution path. */
export function sessionLaunchContext(
  search: string,
  raw: unknown,
  sessionId?: string
): Record<string, unknown> {
  const state = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const query = new URLSearchParams(search);
  const text = [query.get('prompt'), state.launchPrompt, state.initialPrompt].find(
    (value) => typeof value === 'string' && value.trim()
  );
  const purpose = sessionId ? undefined : (query.get('purpose') ?? state.purpose);
  const fallback = pluginLaunchPrompt(purpose);
  const agentId = query.get('id')?.trim();
  return {
    ...state,
    ...(agentId && !('mentionAgent' in state)
      ? { mentionAgent: { id: agentId, name: '所选智能体' } }
      : {}),
    ...(text || fallback ? { launchPrompt: text ?? fallback } : {})
  };
}

function consumedLaunchKeys(userId: string, scope: string): string[] {
  const saved: unknown = JSON.parse(
    sessionStorage.getItem(`keeco.session.launch.${userId}.${scope}`) ?? '[]'
  );
  return Array.isArray(saved)
    ? saved.filter((item): item is string => typeof item === 'string')
    : [];
}

export function hasConsumedSessionLaunch(
  userId: string | undefined,
  scope: string,
  key: string | number
): boolean {
  if (!userId) return false;
  try {
    return consumedLaunchKeys(userId, scope).includes(String(key));
  } catch {
    return false;
  }
}

/** Navigation keys are UI correlation markers, not entity IDs. Keep consumed
 * entries across reload/HMR so restoring an unsent draft does not append twice. */
export function consumeSessionLaunch(
  userId: string | undefined,
  scope: string,
  key: string | number
): boolean {
  if (!userId) return true;
  try {
    const address = `keeco.session.launch.${userId}.${scope}`;
    const keys = consumedLaunchKeys(userId, scope);
    const token = String(key);
    if (keys.includes(token)) return false;
    sessionStorage.setItem(address, JSON.stringify([...keys.slice(-63), token]));
  } catch {
    /* Drafts remain usable when browser storage is unavailable. */
  }
  return true;
}
