import type { CoreSessionTools } from '../../../composition/slots/session.core.js';
import { catalogDiscoveryTools } from '@keeco/contracts';
import { sessionAttachmentReader } from '../attachment-tool.js';
import { scriptReader } from '../script-capability.js';
export default {
  order: 0,
  value: [
    {
      order: 0,
      ids: [
        ...catalogDiscoveryTools,
        'catalog.consult',
        'catalog.result',
        'tools.load',
        scriptReader.id,
        'agent.plan',
        'agent.finish',
        'agent.result',
        'session.prompt'
      ]
    },
    {
      order: 20,
      ids: [
        'session.targets',
        'session.delegation.events',
        'session.delegation.respond',
        'session.delegation.cancel',
        'session.delegate',
        'session.continue.remote',
        'session.delegations'
      ]
    },
    { order: 25, plans: true, ids: ['agent.executePlan', 'session.member.result'] },
    { order: 30, ids: ['session.surface.publish'] },
    {
      order: 45,
      ids: [
        'session.resource.read',
        'session.resource.link',
        'session.title',
        sessionAttachmentReader.id
      ]
    },
    { order: 70, ids: ['session.evidence.read'] }
  ] satisfies CoreSessionTools[]
};
