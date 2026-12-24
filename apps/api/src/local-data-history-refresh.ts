import { sessionToolEvidence } from '@keeco/agent-runtime';
import type {
  SessionHistoryRefresh,
  SessionMaintenanceSourceValidator
} from '@keeco/execution-plane';
import { ProjectFileRevisionChanged } from '@keeco/plugins/composition/libraries/workspace/extraction';
import type { ContextSection } from '@keeco/session';
import { isDataSourceCandidate } from './local-data-model-sources.js';

function mayReferenceProjectFile(section: ContextSection): boolean {
  if (section.role === 'summary') return true;
  if (section.role !== 'notice') return false;
  const [receipt] = sessionToolEvidence([section]);
  return (
    !!receipt &&
    (['agent.result', 'session.evidence.read'].includes(receipt.tool) ||
      isDataSourceCandidate(receipt.tool))
  );
}

/** Only exclude material here. The original dispatch guards still authorize every
 * surviving receipt and every fresh file read under the actual execution binding. */
export function createLocalDataHistoryRefresh(
  validate: SessionMaintenanceSourceValidator
): SessionHistoryRefresh {
  return async ({ principal, sessionId, snapshot, previous }) => {
    const ranges = [...previous];
    const kept = (section: ContextSection) =>
      section.role === 'input' ||
      !ranges.some((range) => section.seq >= range.fromSeq && section.seq <= range.throughSeq);
    const sections = snapshot.sections.filter(kept);
    const candidates = sections.filter(mayReferenceProjectFile).sort((a, b) => a.seq - b.seq);
    for (const section of candidates) {
      try {
        await validate({
          purpose: 'session-history-refresh',
          principal,
          sessionId,
          audience: 'members',
          snapshotDigest: snapshot.digest,
          sections: [section]
        });
      } catch (error) {
        // Unavailable, unsupported and denied sources retain their original
        // dispatch-time guards. Only confirmed drift of the same file can prune history.
        if (!(error instanceof ProjectFileRevisionChanged)) continue;
        const throughSeq = sections.reduce(
          (latest, item) => Math.max(latest, item.seq),
          section.seq
        );
        // Later replies, copied results and summaries may quote this receipt.
        // Keep the user's requests and all turns before the affected material.
        ranges.push({ fromSeq: section.seq, throughSeq });
        return { sections: sections.filter(kept), ranges, changed: true };
      }
    }
    return { sections, ranges, changed: false };
  };
}
