/** Public Meeting tools, published by the Meeting owner. */
export const meetingTools = {
  read: 'meeting.transcript.read',
  wait: 'meeting.transcript.wait',
  update: 'meeting.notes.update'
} as const;

/** These operations stay within the authorized meeting in the current Session. */
export const meetingSessionOwnedTools = [
  meetingTools.read,
  meetingTools.wait,
  meetingTools.update
] as const;

export function isMeetingTool(capability: string): boolean {
  return Object.values(meetingTools).some((tool) => tool === capability);
}

/** Older receipts remain resource-owned even though their entry points are retired. */
export function isRecordedMeetingTool(capability: string): boolean {
  return isMeetingTool(capability) || capability.startsWith('session.meeting.');
}
