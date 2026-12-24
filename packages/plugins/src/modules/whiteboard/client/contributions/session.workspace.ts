import { useDrawingWorkspace, type DrawingTab } from '../sessionWorkspace';
import type {
  SessionWorkspaceContribution,
  SessionWorkspaceBinding,
  SessionWorkspaceHost,
  TabIdentity
} from '@keeco/shared/pluginUI/sessionWorkspace';
declare module '@keeco/shared/pluginUI/sessionWorkspace' {
  interface WorkspaceTabTypes {
    drawing: DrawingTab;
  }
}
const kinds = ['whiteboard'] as const;
function isDrawing(tab: TabIdentity): tab is DrawingTab {
  return tab.kind === kinds[0];
}
function useWorkspace(input: SessionWorkspaceHost): SessionWorkspaceBinding {
  const drawings = useDrawingWorkspace({
    ...input,
    registerGuard: input.workspaceGuards.register,
    open: input.tabs.open
  });
  return {
    commands: drawings.commands,
    overlay: drawings.overlay,
    renderTab: (tab) => (isDrawing(tab) ? drawings.render(tab) : undefined),
    guide: (open) => ({ extraActions: drawings.guide(open) })
  };
}
export default { value: { kinds, useWorkspace } satisfies SessionWorkspaceContribution };
