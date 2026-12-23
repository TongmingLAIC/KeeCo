import { apiGet, apiCommand } from '@keeco/shared/api';
const BASE = '/api/v1';
export interface SessionSkillUpgradeView {
  id: string;
  sessionId: string | null;
  reportId: string;
  candidateId: string;
  baseRevisionId: string;
  status: 'pending' | 'approved' | 'publishing' | 'rejected' | 'published' | 'failed';
  revisionId: string | null;
  createdAt: string;
}

export function getSessionSkillUpgrade(
  sessionId: string,
  requestId: string
): Promise<{ upgrade: SessionSkillUpgradeView; canApprove: boolean }> {
  return apiGet(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/skill-upgrades/${encodeURIComponent(requestId)}`
  );
}

export function decideSessionSkillUpgrade(
  sessionId: string,
  requestId: string,
  approved: boolean
): Promise<{ upgrade: SessionSkillUpgradeView | null }> {
  return apiCommand(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/skill-upgrades/${encodeURIComponent(requestId)}/decision`,
    { approved }
  );
}
