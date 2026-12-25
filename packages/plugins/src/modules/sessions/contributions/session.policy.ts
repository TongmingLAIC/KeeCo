import { catalogDiscoveryTools, goalCompletionErrorCodes } from '@keeco/contracts';
import { sessionAttachmentReader } from '../attachment-tool.js';
import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 31,
  value: {
    module: 'sessions',
    references: { tools: ['session.resource.read'] },
    errorCodes: { 'agent.finish': goalCompletionErrorCodes },
    lookup: {
      local: {
        match: /项目(?:资料|素材)|\bproject materials?\b/iu,
        tools: ['session.resource.read']
      }
    },
    roles: [
      sessionAttachmentReader,
      { id: 'catalog.consult', sessionRole: 'catalogConsultant' },
      { id: 'agent.executePlan', sessionRole: 'planExecutor' }
    ],
    start: ['tools.script'],
    conversation: [
      'tools.load',
      'tools.script',
      ...catalogDiscoveryTools,
      'catalog.result',
      'agent.plan',
      'agent.finish',
      'agent.result',
      'session.evidence.read',
      'session.delegate',
      'session.surface.publish',
      'session.prompt',
      'intent.suggest',
      'session.resource.link',
      'session.title'
    ],
    resources: ['catalog.consult']
  } satisfies SessionPolicy
};
