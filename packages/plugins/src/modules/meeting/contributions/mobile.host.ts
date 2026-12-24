import type { MobileHost, MobileSessionExtension } from '../../../composition/slots/mobile.host.js';
import { registerTrustedMeetings } from '../mobile-entries.js';
import {
  createSessionMeetingEvidenceReader,
  createSessionMeetingTaskTools,
  meetingToolContributions,
  meetingTools,
  type MeetingService
} from '../portable.js';

function sessionExtension(): MobileSessionExtension {
  let service: MeetingService | undefined;
  function requireMeeting() {
    if (!service) throw new Error('会议服务暂不可用。');
    return service;
  }
  return {
    tools(permissions) {
      const owners = {
        meetingEvidence: createSessionMeetingEvidenceReader(
          permissions,
          (actor, sessionId, query) => requireMeeting().evidence(actor, sessionId, query)
        ),
        meetingTask: createSessionMeetingTaskTools(permissions, requireMeeting)
      };
      return meetingToolContributions(() => owners);
    },
    async open(context) {
      const owner = await registerTrustedMeetings(context);
      service = owner.service;
      return {
        entries: owner.entries,
        capabilities: Object.values(meetingTools),
        destination: '本机会议',
        async probe() {
          if (!service?.available) throw new Error('meeting_host_unavailable');
        }
      };
    }
  };
}

export default {
  order: 10,
  value: {
    domain: 'meeting',
    entry: (name) => name.startsWith('meeting.'),
    sessionExtension
  } satisfies MobileHost
};
