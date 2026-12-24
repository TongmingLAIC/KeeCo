import type { WebLoginProvider } from '../../../composition/slots/web.login.js';

export default {
  order: 10,
  value: { provider: 'feishu', mode: 'browser', complete: true } satisfies WebLoginProvider
};
