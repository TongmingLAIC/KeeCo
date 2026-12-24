import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { SessionComposerContribution } from './composer';
import type { SessionWorkspaceContribution } from './workspace';
import type { ConversationDefinition } from '@keeco/interaction-view/conversation';

export interface SessionUIAction {
  key: string;
  label: string;
  icon?: LucideIcon;
  expanded?: boolean;
  disabledReason?: string;
  onExecute: () => void;
}

export interface SessionTimelineEntry {
  key: string;
  at: string;
  node: ReactNode;
}

/** Trusted, current session bindings. This projection is not a plugin inventory or authorization. */
export interface SessionUIContribution {
  key: string;
  actions?: readonly SessionUIAction[];
  timelineEntries?: readonly SessionTimelineEntry[];
  /** Registered only while this trusted session binding is mounted. */
  processDefinitions?: readonly ConversationDefinition[];
  /** Existing authoritative run IDs; affects presentation only. */
  backgroundRunIds?: readonly string[];
  composer?: SessionComposerContribution;
  workspace?: readonly SessionWorkspaceContribution[];
  panels?: { header?: ReactNode; footer?: ReactNode; changes?: ReactNode };
  overlay?: ReactNode;
}

export function composeSessionUI(contributions: readonly SessionUIContribution[]) {
  const counts = new Map<string, number>();
  for (const entry of contributions) counts.set(entry.key, (counts.get(entry.key) ?? 0) + 1);
  // Ambiguous owners must not supply controls for another binding.
  const current = contributions.filter((entry) => counts.get(entry.key) === 1);
  const scopedKey = (owner: string, key: string) => `plugin:${JSON.stringify([owner, key])}`;
  const definitions = current.flatMap((entry) => entry.processDefinitions ?? []);
  return {
    // Ambiguous ownership falls back to the durable generic checkpoint.
    processDefinitions: definitions.filter(
      (definition) => definitions.filter((other) => other.kind === definition.kind).length === 1
    ),
    actions: current.flatMap((entry) =>
      (entry.actions ?? [])
        .filter(
          (action, _, actions) => actions.filter((other) => other.key === action.key).length === 1
        )
        .map((action) => ({ ...action, key: scopedKey(entry.key, action.key) }))
    ),
    timelineEntries: current.flatMap((entry) =>
      (entry.timelineEntries ?? [])
        .filter((item, _, items) => items.filter((other) => other.key === item.key).length === 1)
        .map((item) => ({ ...item, key: scopedKey(entry.key, item.key) }))
    ),
    backgroundRunIds: [...new Set(current.flatMap((entry) => entry.backgroundRunIds ?? []))],
    composer: current.flatMap((entry) =>
      entry.composer
        ? [
            {
              ...entry.composer,
              key: scopedKey(entry.key, entry.composer.key),
              contributionKey: entry.key
            }
          ]
        : []
    ),
    workspace: current.flatMap((entry) => entry.workspace ?? []),
    panels: current.flatMap((entry) =>
      entry.panels ? [{ id: scopedKey(entry.key, 'panels'), ...entry.panels }] : []
    ),
    overlays: current.flatMap((entry) =>
      entry.overlay ? [{ key: entry.key, node: entry.overlay }] : []
    )
  };
}
