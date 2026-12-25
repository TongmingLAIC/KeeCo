import type { ComponentType } from 'react';
import { optionalContribution } from './discovery';
export interface CalendarAccount {
  open: boolean;
  onClose(): void;
  onConnected(completedConnectionId?: string): Promise<void>;
  onSelectCalendar(connectionId: string, calendarId: string): Promise<void>;
  assertActive(): void;
  returnAfterAuthorization?: boolean;
}
export interface CalendarLogin extends CalendarAccount {
  renewAccount?: { id: string; label: string; requestedScopes?: string[]; authorizeUrl?: string };
}
export interface CalendarSync extends Omit<CalendarAccount, 'open'> {
  onSync(connectionId: string): Promise<void>;
}
export type CalendarLoginDialog = ComponentType<CalendarLogin>;
export type CalendarAccountDialog = ComponentType<CalendarAccount>;
export type CalendarSyncDialog = ComponentType<CalendarSync>;
export const CalendarLoginForm = optionalContribution<CalendarLoginDialog>(
  'calendar.login',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/calendar.login.ts',
    { eager: true, import: 'default' }
  )
);
export const CalendarAccountForm = optionalContribution<CalendarAccountDialog>(
  'calendar.account',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/calendar.account.ts',
    { eager: true, import: 'default' }
  )
);
export const CalendarSyncForm = optionalContribution<CalendarSyncDialog>(
  'calendar.sync',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/calendar.sync.ts',
    { eager: true, import: 'default' }
  )
);
