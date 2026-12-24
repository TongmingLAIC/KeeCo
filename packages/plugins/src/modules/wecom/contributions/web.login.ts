import type { WebLoginProvider } from '../../../composition/slots/web.login.js';

export default {
  order: 20,
  value: { provider: 'wecom', mode: 'unavailable' } satisfies WebLoginProvider
};
