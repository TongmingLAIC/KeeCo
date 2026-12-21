import { drafts } from './contributions.js';

export const manualEntries = new Set([
  ...drafts.map((rule) => 'device.' + rule.action),
  'device.share.text',
  'device.file.share',
  'device.contact.pick',
  'device.media.pick',
  'device.file.pick',
  'device.calendar.create'
]);
export const indirectEntries = new Set([
  'device.app.open',
  'device.browser.open',
  'device.clipboard.write'
]);

// Neither the Android notes editor nor a share sheet reports a saved note.
export function requestedHandoff(part: string) {
  if (/分享|共享到|共享给|共享面板|\bshare\b/iu.test(part)) {
    if (
      /附件|图片|照片|文件|视频|PDF|\b(?:files?|photos?|images?|documents?|attachments?)\b/iu.test(
        part
      )
    )
      return 'device.file.share';
    return 'device.share.text';
  }
  const draft = drafts.find((rule) => rule.matches(part));
  if (draft) return 'device.' + draft.action;
}

export const referenceLookups = new Set([
  'device.calendar.read',
  'device.calendars.read',
  'device.contacts.read',
  'device.reminders.read',
  'device.notifications.read',
  'device.appAlarms.read'
]);
