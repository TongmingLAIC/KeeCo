import type { DashboardSection } from '@keeco/shared/pluginUI/homeDashboard';
import { AgendaSummary, useAgendaOverview } from '../HomeAgenda';

export default {
  value: {
    useOverview: useAgendaOverview,
    Summary: AgendaSummary,
    refreshOnAttention: ['agenda']
  } satisfies DashboardSection
};
