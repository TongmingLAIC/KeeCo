import type { DeviceAttachments } from '@keeco/shared/pluginUI/deviceAttachments';

export default {
  'document.scan': { kind: 'picker', sources: { scan: { format: 'pdf' } } }
} satisfies DeviceAttachments;
