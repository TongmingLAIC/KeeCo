import { mobileSharedText } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { DeviceAttachments } from '@keeco/shared/pluginUI/deviceAttachments';
import { handoffOutcome } from '../../client/deviceHandoff';

import failures from './failures';

const sharing = failures.actions['file.share'];

export default {
  'share.receive': {
    kind: 'inbox',
    event: 'keeco:share-available',
    caption: (data) => mobileSharedText.safeParse(data).data?.text,
    unclaimed: (error) =>
      error instanceof Error &&
      (error.cause === 'foreground_required' || error.cause === 'device_busy')
  },
  'file.share': {
    kind: 'batch',
    destination: 'share',
    available: ({ multiShare }) => multiShare,
    invalid: () => copy(sharing.file_unavailable_or_too_large),
    failed: (error) => (error instanceof Error ? error.message : copy(sharing.share_failed)),
    completed: ({ status, data }) => {
      const message = handoffOutcome('file.share', status, data);
      return message ? { tone: 'info', message } : undefined;
    }
  }
} satisfies DeviceAttachments;
