import type { PersonalDeviceKind } from '@keeco/contracts/mobile-device';

/** Native I/O behind the trusted owner only. Job numbers are ephemeral handles, not entity IDs. */
export interface TrustedDeviceFacility {
  call(
    operation:
      | 'inspect-image'
      | 'describe'
      | 'provider.session'
      | 'share.session'
      | 'systemSearch.session'
      | 'folders.session'
      | 'original.retain'
      | 'original.open'
      | 'original.release'
      | 'signals.clear'
      | 'jobs.session'
      | `${PersonalDeviceKind}.session`
      | 'start'
      | 'poll'
      | 'read'
      | 'append'
      | 'present'
      | 'release'
      | 'close',
    payload: string
  ): string;
}
