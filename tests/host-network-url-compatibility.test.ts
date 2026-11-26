import { expect, it } from 'vitest';
import { hostNetworkProxy, hostNetworkTarget } from '../packages/contracts/src/host-network.js';

it('validates the same network references without URL.parse', () => {
  const original = Object.getOwnPropertyDescriptor(URL, 'parse');
  Reflect.deleteProperty(URL, 'parse');
  try {
    expect(hostNetworkTarget.safeParse('https://example.test/a?search=1').success).toBe(true);
    expect(hostNetworkTarget.safeParse('not an absolute URL').success).toBe(false);
    expect(hostNetworkProxy.safeParse('https://proxy.example.test').success).toBe(true);
    expect(hostNetworkProxy.safeParse('https://proxy.example.test/path').success).toBe(false);
  } finally {
    if (original) Object.defineProperty(URL, 'parse', original);
  }
});
