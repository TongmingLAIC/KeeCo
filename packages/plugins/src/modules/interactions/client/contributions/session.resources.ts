import { sessionResourceActions } from '../session/sessionResourceActions';
import { sessionResourceGuide } from '../session/sessionResourceGuide';
import type { InteractionTab } from '../session/useInteractionTabs';
declare module '@keeco/shared/pluginUI/sessionWorkspace' {
  interface WorkspaceTabTypes {
    interaction: InteractionTab;
  }
}
import { useResourceWorkspace } from '@keeco/plugins/interactions/client/session/workspace';

const value = { useResourceWorkspace, sessionResourceGuide, sessionResourceActions };
export default { value };
