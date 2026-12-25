import type { SystemRecordInput } from '@keeco/contracts';
import { optionalContribution } from './discovery';

/** The reminders application of this computer. */
export interface SystemReminders {
  offered(signal: AbortSignal): Promise<boolean>;
  create(input: SystemRecordInput<'reminders.create'>): Promise<void>;
}
export const systemReminders = optionalContribution<SystemReminders>(
  'system.reminders',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/system.reminders.ts',
    { eager: true, import: 'default' }
  )
);
