import { mobileSessionTools } from '../mobile-tools.js';
import { capabilityDiscoveryTool } from '../capability-discovery.js';
import type { MobileHost } from '../../../composition/slots/mobile.host.js';
import { sessionAttachmentReader } from '../attachment-tool.js';
export default {
  order: 0,
  value: {
    domain: 'sessions',
    application: true,
    sessionStorage: { discovery: capabilityDiscoveryTool, tools: mobileSessionTools },
    fileReads: [sessionAttachmentReader.id],
    entry: (name) =>
      name !== 'session.search' &&
      name !== 'session.input.submit' &&
      (name.startsWith('session.') || name.startsWith('workspace.files.')),
    transfer: (name) => name.startsWith('session.') || name === 'run.approvals'
  } satisfies MobileHost
};
