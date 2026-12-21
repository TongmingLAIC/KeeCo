import { downloadPreview } from './deviceJobs';

export { deviceJobOutcome } from './deviceJobs';
export { handoffOutcome } from './deviceHandoff';

// Old activity snapshots may repeat a private URL in both the target and query.
// Redaction must survive plugin removal, failed calls and malformed arguments.
export function recordedDeviceInput(identities: readonly unknown[], args: unknown) {
  if (!identities.includes('device.downloads.start')) return;
  const input = downloadPreview(args);
  return { input, target: input?.origin };
}
