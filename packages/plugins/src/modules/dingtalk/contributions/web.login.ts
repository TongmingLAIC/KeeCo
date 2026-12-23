import type { WebLoginProvider } from '../../../composition/slots/web.login.js';

export default {
  order: 30,
  value: { provider: 'dingtalk', mode: 'unavailable' } satisfies WebLoginProvider
};
