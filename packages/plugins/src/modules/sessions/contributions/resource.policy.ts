import type { ResourcePolicy } from '../../../composition/resource-policy.js';
import { sessionAttachmentReader } from '../attachment-tool.js';

export default {
  order: 0,
  value: {
    module: 'sessions',
    boundReads: ['sessions.files.read'],
    web(id) {
      if (id === sessionAttachmentReader.id)
        return {
          schema: sessionAttachmentReader.schema,
          domains: sessionAttachmentReader.webDomains
        };
    }
  } satisfies ResourcePolicy
};
