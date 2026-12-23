import type { DeviceAttachments } from '@keeco/shared/pluginUI/deviceAttachments';

export default {
  'media.pick': { kind: 'picker', sources: { photos: {} } },
  'photo.save': { kind: 'save', destination: 'savePhoto' }
} satisfies DeviceAttachments;
