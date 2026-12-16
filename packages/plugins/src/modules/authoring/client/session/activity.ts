import { useMemo } from 'react';
import type { SessionItemView } from '@keeco/contracts';
import { record } from '@keeco/shared/pluginUI/callValues';
import type { SessionExtensionOwner } from '@keeco/shared/pluginUI/sessionExtensions';

export interface AuthoringSession {
  identity: string | null;
  sessionId: string | undefined;
  enabled: boolean;
  inputs: readonly {
    id: string;
    kind?: string;
    status: string;
    text?: string;
    questionContinuation?: unknown;
  }[];
  items?: Readonly<Record<string, SessionItemView>>;
  toolActivity: SessionExtensionOwner['toolActivity'];
  hasOtherInteraction: boolean;
}

const commands = {
  creator: /^\/(?:skill|agent)-creator(?:\s|$)/,
  optimize: /^\/(?:skill|agent)-optimize(?:\s|$)/
};
const tools = {
  creator:
    /^(?:skill|agent)_creator_(?:create|read|record_requirements|revise|test|prepare_publication)$/,
  optimize: /^(?:skill|agent)_optimize_(?:read|record_requirements|configure)$/
};

export function useAuthoringActivity(
  { enabled, identity, sessionId, inputs, items, toolActivity }: AuthoringSession,
  kind: keyof typeof commands
) {
  return useMemo(() => {
    if (!enabled || !identity || !sessionId) return;
    const calls = toolActivity?.((tool) => tools[kind].test(tool), 'history');
    const command = (text: unknown, status: unknown, inputKind: unknown, claimed = false) =>
      typeof text === 'string' &&
      commands[kind].test(text.trimStart()) &&
      (!inputKind || inputKind === 'advance' || inputKind === 'queue') &&
      (['attached', 'runtime_received', 'applied', 'processed', 'claimed'].includes(
        String(status)
      ) ||
        (claimed && (status === 'failed' || status === 'canceled')));
    const pending = inputs.findLast(
      (row) => !row.questionContinuation && command(row.text, row.status, row.kind)
    );
    // The detail endpoint only includes pending inputs. Completed commands live in the timeline.
    const history = [];
    for (const item of Object.values(items ?? {})) {
      if (item.sessionId !== sessionId || item.kind !== 'user_message') continue;
      const row = record(item.payload);
      if (!row || row.origin || row.historical || row.rejected) continue;
      if (command(row.text ?? row.excerpt, row.status, row.kind, !!item.requestedExecution))
        history.push([item.itemId, item.revision, row.status]);
    }
    if (calls || pending || history.length)
      return JSON.stringify([calls, pending?.id, pending?.status, history]);
  }, [enabled, identity, sessionId, inputs, items, toolActivity, kind]);
}

export function candidateActivity(owner: SessionExtensionOwner) {
  return (
    owner.sessionId &&
    owner.toolActivity?.(
      (tool) =>
        tool === 'creation.generate' || tool === 'creation.edit' || tool === 'creation.read',
      'history'
    )
  );
}
