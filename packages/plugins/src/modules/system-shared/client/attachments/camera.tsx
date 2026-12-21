import type { DeviceAttachments } from '@keeco/shared/pluginUI/deviceAttachments';

export default {
  'camera.capture': {
    kind: 'picker',
    sources: { photo: { kind: 'photo' }, video: { kind: 'video' } }
  }
} satisfies DeviceAttachments;
