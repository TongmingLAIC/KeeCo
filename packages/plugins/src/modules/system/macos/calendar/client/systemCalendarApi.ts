import { systemCalendarReply, type SystemCalendarRequest } from '@keeco/contracts';
import { apiCommand } from '@keeco/shared/api/client';

export const systemCalendarApi = {
  systemCalendar: async (id: string, request: SystemCalendarRequest, signal?: AbortSignal) =>
    systemCalendarReply.parse(
      await apiCommand<unknown>(
        `/api/v1/plugins/installations/${encodeURIComponent(id)}/system-calendar`,
        request,
        { signal, inheritTenantScope: false }
      )
    )
};
