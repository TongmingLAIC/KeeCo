import type { DeviceAttachments } from '@keeco/shared/pluginUI/deviceAttachments';

export default {
  'media.pick': { kind: 'picker', sources: { photos: {} } }
} satisfies DeviceAttachments;
