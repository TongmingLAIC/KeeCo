import type { DeviceAttachments } from '@keeco/shared/pluginUI/deviceAttachments';

export default {
  'audio.record': { kind: 'picker', sources: { audio: { seconds: 60 } } },
  'screen.record': { kind: 'picker', sources: { screen: { seconds: 15 } } }
} satisfies DeviceAttachments;
