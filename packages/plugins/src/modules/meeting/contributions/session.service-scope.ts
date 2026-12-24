import type { ServiceScope } from '../../../composition/slots/session.service-scope.js';
import { meetingServiceFirstInputTools, meetingServiceToolScope } from '../research-tool-scope.js';

export default {
  order: 0,
  value: {
    preflight: meetingServiceToolScope,
    firstInput: meetingServiceFirstInputTools
  } satisfies ServiceScope
};
