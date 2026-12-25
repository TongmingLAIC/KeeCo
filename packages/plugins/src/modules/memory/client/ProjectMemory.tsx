import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ContentState } from '@keeco/components/basic';
import { useCallback } from 'react';
import type { SaveProjectMemory } from '@keeco/contracts';
import { useMemoryTransport } from './transport';
import { MemoryDocument } from './MemoryDocument';

export function ProjectMemory({
  projectId,
  active,
  onBrowse
}: {
  projectId: string;
  active: boolean;
  onBrowse?: () => void;
}) {
  const { projectMemoryApi } = useMemoryTransport();
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (!projectMemoryApi) return <ContentState title={interfaceCopy('当前入口不可用。')} />;
  return (
    <ProjectDocument
      projectId={projectId}
      active={active}
      onBrowse={onBrowse}
      projectMemoryApi={projectMemoryApi}
    />
  );
}

function ProjectDocument({
  projectId,
  active,
  onBrowse,
  projectMemoryApi
}: Parameters<typeof ProjectMemory>[0] & {
  projectMemoryApi: NonNullable<ReturnType<typeof useMemoryTransport>['projectMemoryApi']>;
}) {
  const read = useCallback(
    async () => ({ ...(await projectMemoryApi.read(projectId)), private: false }),
    [projectId, projectMemoryApi]
  );
  const write = useCallback(
    (input: SaveProjectMemory) =>
      projectMemoryApi.save(projectId, {
        commandId: input.commandId,
        expectedRevision: input.expectedRevision,
        memory: input.memory,
        enabled: input.enabled
      }),
    [projectId, projectMemoryApi]
  );
  return (
    <MemoryDocument
      key={projectId}
      label={interfaceCopy('项目记忆')}
      active={active}
      scope={{ kind: 'project', id: projectId }}
      onBrowse={onBrowse}
      read={read}
      write={write}
    />
  );
}
