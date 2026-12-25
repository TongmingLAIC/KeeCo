import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { ProjectTabProvider } from '@keeco/shared/pluginUI/projectTabs';
import { useMeetingAgendaProject } from '../index';

export default {
  value: function useProjectTab({ projectId, subjectId }) {
    return useMeetingAgendaProject(projectId, subjectId);
  }
} satisfies Contribution<ProjectTabProvider>;
