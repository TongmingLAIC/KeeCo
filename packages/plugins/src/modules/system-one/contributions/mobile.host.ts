import type { MobileHost } from '../../../composition/slots/mobile.host.js';
export default {
  order: 10,
  value: { domain: 'system-one', decisionSupport: { destination: '本机会话' } } satisfies MobileHost
};
