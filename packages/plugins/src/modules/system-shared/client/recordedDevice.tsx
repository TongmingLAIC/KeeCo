import { downloadPreview } from '../../../libraries/devices/downloads/client/preview';

export { deviceJobOutcome } from '../../../libraries/devices/client/deviceJobs';
export { handoffOutcome } from '../../../libraries/devices/client/deviceHandoff';

// Old activity snapshots may repeat a private URL in both the target and query.
// Redaction must survive plugin removal, failed calls and malformed arguments.
export function recordedDeviceInput(identities: readonly unknown[], args: unknown) {
  if (!identities.includes('device.downloads.start')) return;
  const input = downloadPreview(args);
  return { input, target: input?.origin };
}
