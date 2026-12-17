import { Button } from '@keeco/components/basic';
import { memoryManagement } from '@keeco/plugins/memory/public';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ApplicationSlot } from '../plugins/runtime';
export function ProjectPanels({
  projectId,
  active,
  onBrowse
}: {
  projectId: string;
  active: boolean;
  onBrowse?: () => void;
}) {
  const native = hostCapability('mobileRuntime');
  return (
    <ApplicationSlot
      name="project.panel"
      bundledPluginKey={native ? memoryManagement.key : undefined}
      fallback={
        native && onBrowse ? (
          <Button onClick={onBrowse}>{interfaceCopy('查看项目记忆')}</Button>
        ) : null
      }
      owner={{ project: { id: projectId, active, ...(onBrowse ? { onBrowse } : {}) } }}
    />
  );
}
