import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceKeePanelContribution } from '@keeco/shared/pluginUI/workspaceKeePanel';
import { KeePanel, useKeeBinding } from '../KeePanel';
import KeeRunningTasks from '../KeeRunningTasks';

export default {
  value: {
    Panel: KeePanel,
    RunningTasks: KeeRunningTasks,
    useBinding: useKeeBinding
  } satisfies WorkspaceKeePanelContribution
} satisfies Contribution<WorkspaceKeePanelContribution>;
