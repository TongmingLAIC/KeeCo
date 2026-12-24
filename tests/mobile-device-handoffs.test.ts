import { expect, it, vi } from 'vitest';
import { deviceHandoffs } from '../apps/mobile/host/device-handoffs.js';
import { readDeviceOperations } from '../apps/mobile/host/device-operations.js';

it.each(['switch', 'stop'] as const)(
  'discards a pending cold share restore after %s',
  async (event) => {
    const binding = vi.fn();
    let owner = { ownerId: 'first', expiresAt: new Date(60_000).toISOString() };
    const session = deviceHandoffs({
      declared: readDeviceOperations('android'),
      supported: new Set(['share.receive']),
      capabilities: { shareSession: true },
      sessionBinding: () => binding,
      owner: () => owner,
      now: () => 1_000,
      availability: async () => (_domain, installedOnly) => !installedOnly
    });
    const restore = session.restore();
    if (event === 'switch') {
      session.renew('second', owner.expiresAt);
      owner = { ...owner, ownerId: 'second' };
    } else session.set('android-share', false);
    await restore;
    if (event === 'stop')
      expect(binding).toHaveBeenCalledExactlyOnceWith(undefined, undefined, true);
    else expect(binding).not.toHaveBeenCalled();
  }
);
