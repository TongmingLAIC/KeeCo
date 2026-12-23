import type { MobileRuntime } from '../../../composition/slots/mobile.runtime.js';
import { openTrustedMemory } from '../mobile-entries.js';

export default {
  order: 10,
  value: { open: openTrustedMemory } satisfies MobileRuntime
};
