import type { ConnectionLink } from '../../../composition/slots/connection.link.js';
import { createEnterpriseLinkPlugin } from '../index.js';

export default {
  order: 10,
  value: { authorization: createEnterpriseLinkPlugin } satisfies ConnectionLink
};
