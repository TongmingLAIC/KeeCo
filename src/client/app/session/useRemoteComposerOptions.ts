import { useState } from 'react';
import { z } from 'zod';
import {
  peerSessionModelIdSchema,
  sessionTaskModeSchema,
  type PeerSessionComposer,
  type SessionTaskMode
} from '@keeco/contracts';
import type { AgentInputComposerProps } from '@keeco/components/advanced/AgentInputComposer';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { remoteSessionKey, type RemoteSessionTarget } from './SessionAccess';

const choiceSchema = z.object({
  modelId: peerSessionModelIdSchema.optional(),
  taskMode: sessionTaskModeSchema.optional()
});
type Choice = z.infer<typeof choiceSchema>;
const storageKey = (key: string) => 'keeco.peer-composer.' + key;

function read(key: string): Choice {
  if (!key) return {};
  try {
    return choiceSchema.parse(JSON.parse(sessionStorage.getItem(storageKey(key)) ?? '{}'));
  } catch {
    return {};
  }
}

function save(key: string, choice: Choice) {
  try {
    sessionStorage.setItem(storageKey(key), JSON.stringify(choice));
  } catch {
    // The active editor still owns the choice when storage is disabled.
  }
}

export function remoteComposerKey(identity: string, scope: string) {
  return JSON.stringify([identity, scope]);
}

export function useRemoteComposerOptions(
  key: string,
  composer: PeerSessionComposer | undefined,
  locked: boolean
) {
  const [draft, setDraft] = useState(() => ({ key, choice: read(key) }));
  const choice = draft.key === key ? draft.choice : read(key);
  if (draft.key !== key) setDraft({ key, choice });
  const change = (update: Choice) => {
    if (!composer || !key || locked) return;
    const next = { ...choice, ...update };
    setDraft({ key, choice: next });
    save(key, next);
  };
  const { modelId, taskMode } = choice;
  const expired =
    !!modelId && !composer?.models.some((m) => (m.modelCatalogId || m.modelId) === modelId);
  const missing = !!composer && !composer.models.length;
  const invalid = expired || missing || (!!taskMode && !composer);
  const props: Partial<AgentInputComposerProps> = {
    permissionStatus: 'remote',
    models: composer?.models ?? [],
    modelId: modelId ?? 'auto',
    defaultModelId: composer?.defaultModelId,
    modelReadOnly: locked,
    modelExpired: expired,
    onModelChange: (id) => change({ modelId: id === 'auto' ? undefined : id }),
    modelsError: missing
      ? interfaceCopy('对方设备没有可用模型，请检查该设备的模型设置。')
      : undefined,
    taskMode: composer
      ? {
          value: taskMode ?? 'execute',
          onChange: (value: SessionTaskMode) => change({ taskMode: value })
        }
      : undefined
  };
  return {
    props,
    invalid,
    input:
      composer && !invalid
        ? {
            ...(modelId ? { modelId } : {}),
            ...(taskMode ? { executionOptions: { taskMode } } : {})
          }
        : {},
    continueInSession(identity: string, target: RemoteSessionTarget) {
      if (composer && !invalid)
        save(remoteComposerKey(identity, 'session:' + remoteSessionKey(target)), choice);
    }
  };
}
