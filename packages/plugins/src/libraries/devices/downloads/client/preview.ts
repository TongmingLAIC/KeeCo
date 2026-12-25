import { mobileDeviceActions } from '@keeco/contracts/mobile-device';

/** A URL path can carry a private identifier. The final review on the phone shows the full link. */
export function downloadPreview(input: unknown) {
  const parsed = mobileDeviceActions['downloads.start'].safeParse(input);
  if (!parsed.success) return;
  return { origin: new URL(parsed.data.url).origin, name: parsed.data.name };
}
