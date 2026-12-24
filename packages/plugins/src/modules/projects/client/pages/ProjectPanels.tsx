import { Button } from '@keeco/components/basic';
import { memoryPluginKey } from '@keeco/shared/pluginUI/workspacePersonalEntries';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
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
    <SlotOutlet
      name="project.panel"
      bundledPluginKey={native ? memoryPluginKey : undefined}
      fallback={
        native && onBrowse ? (
          <Button onClick={onBrowse}>{interfaceCopy('查看项目记忆')}</Button>
        ) : null
      }
      owner={{ project: { id: projectId, active, ...(onBrowse ? { onBrowse } : {}) } }}
    />
  );
}
