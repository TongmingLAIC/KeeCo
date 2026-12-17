import {
  meetingClientUrl,
  meetingJoinUrl,
  type MeetingLaunchReceipt
} from '@keeco/contracts/desktop-host';

export function createMeetingLauncher(host: {
  applicationForProtocol: (url: string) => string;
  openExternal: (url: string) => Promise<void>;
}) {
  return async (candidate: string, meetingCode?: string): Promise<MeetingLaunchReceipt> => {
    const url = meetingJoinUrl(candidate);
    if (!url) throw new Error('meeting_open_denied');
    const native = meetingClientUrl(url, meetingCode);
    if (native) {
      try {
        if (host.applicationForProtocol(native)) {
          await host.openExternal(native);
          return { requested: true, target: 'client' };
        }
      } catch {
        // A stale registration or OS launch failure can still use the original invitation.
      }
    }
    await host.openExternal(url);
    return { requested: true, target: 'web' };
  };
}
