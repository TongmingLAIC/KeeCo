import { sessionResourceActions } from '../session/sessionResourceActions';
import type { InteractionTab } from '../session/useInteractionTabs';
declare module '@keeco/shared/pluginUI/sessionWorkspace' {
  interface WorkspaceTabTypes {
    interaction: InteractionTab;
  }
}
import { useResourceWorkspace } from '@keeco/plugins/interactions/client/session/workspace';

const value = { useResourceWorkspace, sessionResourceActions };
export default { value };
