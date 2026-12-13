import type { SessionMeeting } from '@keeco/contracts';

/** Existing transcript positions and revision numbers remain the evidence references. */
export function splitMeetingParts(
  record: SessionMeeting,
  sourceCount: number,
  revision: number,
  currentRevision = revision
) {
  if (record.sources.length < sourceCount || record.revision < currentRevision)
    throw new Error('meeting_snapshot_stale');
  const sources = record.sources.slice(sourceCount);
  if (sources.some((source, index) => source.position !== sourceCount + index + 1))
    throw new Error('meeting_transcript_position_invalid');
  const revisions = (record.revisions ?? []).filter((item) => item.revision > revision);
  // Historical meetings can predate revision archiving. Preserve those gaps;
  // never fabricate missing snapshots or restart their revision numbering.
  if (
    revisions.some(
      (item, index) =>
        !Number.isSafeInteger(item.revision) ||
        item.revision <= (revisions[index - 1]?.revision ?? revision) ||
        item.revision > record.revision
    )
  )
    throw new Error('meeting_revision_position_invalid');
  return { body: { ...record, sources: [], revisions: [] }, sources, revisions };
}
