import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceProjectAgendaContribution } from '@keeco/shared/pluginUI/workspaceProjectAgenda';
import { useMeetingAgendaProject } from '../index';

export default {
  value: {
    useProjectContribution: useMeetingAgendaProject
  } satisfies WorkspaceProjectAgendaContribution
} satisfies Contribution<WorkspaceProjectAgendaContribution>;
