import type { SystemCalendarEvent } from '@keeco/contracts';
export interface CalendarCliDriver {
  available: boolean;
  login(
    ownerId: string,
    profileId: string,
    signal: AbortSignal,
    onUrl: (url: string) => void
  ): Promise<void>;
  identity(
    ownerId: string,
    profileId: string,
    signal?: AbortSignal
  ): Promise<{ openId: string; label: string }>;
  read(
    ownerId: string,
    profileId: string,
    from: string,
    to: string,
    signal?: AbortSignal
  ): Promise<{ events: SystemCalendarEvent[]; cancelledIds: string[] }>;
  remove(ownerId: string, profileId: string): Promise<void>;
}
