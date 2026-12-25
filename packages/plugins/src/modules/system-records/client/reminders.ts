import type { SystemRecordAccess } from '@keeco/contracts';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import type { SystemReminders } from '@keeco/shared/pluginUI/systemReminders';

const path = '/api/v1/system-records/reminders';

export const systemReminders: SystemReminders = {
  offered: async (signal) => {
    try {
      const { access } = await apiGet<{ access: SystemRecordAccess }>(`${path}/access`, {
        signal,
        inheritTenantScope: false
      });
      return access === 'granted' || access === 'not-determined';
    } catch {
      return false;
    }
  },
  create: async (input) => {
    await apiCommand(path, input, { inheritTenantScope: false });
  }
};
