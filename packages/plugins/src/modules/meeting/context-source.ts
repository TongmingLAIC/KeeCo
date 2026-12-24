import { sha256Hex } from '@keeco/contracts/sha256';
import { meetingDigestSchema, type SessionMeeting } from '@keeco/contracts';
import { personalDataOwnerId, personalDataOwnerRef } from '@keeco/identity/portable';
import {
  meetingContextText,
  meetingContextProjection,
  renderMeetingContextProjection,
  type MeetingActor
} from './service.js';
import type { MeetingStore } from './store.js';

import { isMeetingContextSection, type Section } from '../../libraries/recordings.js';
export { isMeetingContextSection } from '../../libraries/recordings.js';
/** Caller must first prove original sealed Run/admission and current model dispatch.
 * The original meeting owner remains responsible for current application/member checks. */
export function createMeetingContextValidator(options: {
  store: Pick<MeetingStore, 'read'>;
  authorize(actor: MeetingActor, sessionId: string): Promise<void>;
}) {
  return async (
    actor: MeetingActor,
    context: { sessionId: string; digest: string; sections: readonly Section[] }
  ) => {
    const sections = context.sections.filter(isMeetingContextSection);
    if (!sections.length) return;
    if (sha256Hex(JSON.stringify(context.sections)) !== context.digest)
      throw new Error('meeting_context_seal_invalid');
    await options.authorize(actor, context.sessionId);
    const row = await options.store.read(context.sessionId, { history: true });
    if (!row || row.subjectId !== personalDataOwnerId(actor))
      throw new Error('meeting_context_source_unavailable');
    const meeting = row.meeting;
    for (const section of sections) {
      if (section.role !== 'notice' || section.inputId !== null)
        throw new Error('meeting_context_source_invalid');
      const source = section.meetingSource;
      if (
        source &&
        (source.kind !== 'meeting-context' ||
          source.sessionId !== context.sessionId ||
          source.meetingId !== meeting.id ||
          JSON.stringify(source.owner) !== JSON.stringify(personalDataOwnerRef(actor)) ||
          source.textDigest !== sha256Hex(section.text))
      )
        throw new Error('meeting_context_source_invalid');
      let projection: Record<string, unknown>;
      try {
        projection = JSON.parse(section.text.slice(section.text.indexOf('{')));
      } catch {
        throw new Error('meeting_context_legacy_unverifiable');
      }
      const through = projection?.totalSources as number | undefined;
      if (
        !Number.isSafeInteger(through) ||
        through! <= 0 ||
        through! > meeting.sources.length ||
        (source && source.through !== through)
      )
        throw new Error('meeting_context_source_invalid');
      if (source) {
        // Only the original sealed Run can supply this metadata. Its digest and capture issues
        // describe that admitted snapshot; later legitimate updates do not rewrite its facts.
        if (
          !Number.isSafeInteger(source.revision) ||
          source.revision < 0 ||
          source.revision > meeting.revision ||
          !Number.isSafeInteger(projection.processedThrough) ||
          (projection.processedThrough as number) < 0 ||
          (projection.processedThrough as number) > through! ||
          typeof projection.digestOmitted !== 'boolean' ||
          !Array.isArray(projection.captureIssues)
        )
          throw new Error('meeting_context_source_invalid');
        if (
          projection.digestOmitted
            ? 'digest' in projection
            : projection.digest !== undefined &&
              (!meetingDigestSchema.safeParse(projection.digest).success ||
                JSON.stringify(projection.digest).length > 16000)
        )
          throw new Error('meeting_context_source_invalid');
        const expected = {
          ...meetingContextProjection({ ...meeting, sources: meeting.sources.slice(0, through) }),
          digest: projection.digest as SessionMeeting['digest'],
          digestOmitted: projection.digestOmitted,
          processedThrough: projection.processedThrough as number,
          captureIssues: projection.captureIssues as NonNullable<SessionMeeting['captureIssues']>
        };
        if (renderMeetingContextProjection(expected) !== section.text)
          throw new Error('meeting_context_source_invalid');
        continue;
      }
      const versions: SessionMeeting[] = [
        meeting,
        ...(meeting.revisions ?? []).map((revision) => ({
          ...meeting,
          revision: revision.revision,
          digest: revision.digest,
          processedThrough: revision.through,
          captureIssues: revision.captureIssues
        }))
      ];
      // Revision zero has no archive: only a still-retained current zero revision can prove it.
      const matched = versions.some(
        (version) =>
          version.processedThrough <= through! &&
          meetingContextText({ ...version, sources: meeting.sources.slice(0, through) }) ===
            section.text
      );
      if (!matched) throw new Error('meeting_context_legacy_unverifiable');
    }
    await options.authorize(actor, context.sessionId);
  };
}
