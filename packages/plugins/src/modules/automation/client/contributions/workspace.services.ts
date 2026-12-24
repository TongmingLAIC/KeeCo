import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFactories } from '@keeco/shared/pluginUI/workspaceServices';
import type { AutomationTask, AutomationRun } from '../api';
import * as hooks from '../hooks';
import * as model from '../automationTaskModel';

const scheduling = {
  useTasks: (enabled: boolean) => hooks.useAutomationTasks({ enabled, retry: false }),
  useRuns: (taskId?: string) =>
    hooks.useAutomationRuns(taskId, { enabled: Boolean(taskId), retry: false }),
  useCreate: (onSuccess: () => void) => hooks.useCreateAutomationTask({ onSuccess }),
  useSetEnabled: () => hooks.useSetAutomationTaskEnabled(),
  useResourceChoices: (enabled: boolean) => hooks.useAutomationResourceChoices(enabled),
  get resourceChoicesKey() {
    return hooks.automationResourceChoicesKey;
  },
  frequency: (task: AutomationTask) =>
    model.formatScheduleCondition(model.fromAutomationTaskWire(task).frequency),
  runLabel: (run: AutomationRun) => model.runStatusLabels[run.status],
  settingsHref: (id: string) => '/automations/' + encodeURIComponent(id)
};

declare module '@keeco/shared/pluginUI/workspaceServices' {
  interface WorkspaceServices {
    'automation.scheduling': typeof scheduling;
  }
}

export default {
  value: { 'automation.scheduling': () => scheduling }
} satisfies Contribution<WorkspaceFactories>;
