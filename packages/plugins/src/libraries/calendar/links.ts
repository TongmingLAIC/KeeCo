import {
  meetingJoinUrl as validatedMeetingJoinUrl,
  extractMeetingLinks as allMeetingLinks
} from '@keeco/contracts';

export function meetingJoinUrl(value: string): string | null {
  const link = validatedMeetingJoinUrl(value);
  return link &&
    ['meeting.tencent.com', 'vc.feishu.cn', 'vc.larksuite.com'].includes(new URL(link).hostname)
    ? link
    : null;
}
export function extractMeetingLinks(text: string): string[] {
  return allMeetingLinks(text).filter((link) => meetingJoinUrl(link) !== null);
}
