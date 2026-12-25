export type LinkeeCommunityAuthorization =
  | { state: 'unchecked' | 'unavailable' }
  | { state: 'verified'; canPublish: boolean; scopes: string[] };

export const linkeePublicationStatementVersion = 'v1';
export type LinkeeSubmissionStatus = {
  id: string;
  key: string;
  kind: 'agent' | 'plugin' | 'skill';
  version: string;
  reviewStatus: 'draft' | 'pending' | 'approved' | 'rejected' | 'unavailable';
  reviewNote: string;
  isListed: boolean;
  publishedVersion: string | null;
};

export type LinkeeCommunityStatus = {
  enabled: true;
  authorization: LinkeeCommunityAuthorization;
  settingsUrl: string;
  submissionsUrl?: string;
  authorizationRequest: { url: string; expiresAt: string } | null;
  authorizationNotice: 'expired' | 'denied' | 'unreachable' | null;
  reconnectRequired: boolean;
  account: { id: string; username: string } | null;
  team?: { id: string; name: string };
  expiresAt: string | null;
  /** Server expresses a permanent grant as a far-future sentinel expiresAt and flags it here. */
  permanent?: boolean;
  credentialStorage: boolean;
  attribution: string;
};

export function linkeeCommunitySubmissionUrl(submissionsUrl: string, id?: string): string {
  if (!id) return submissionsUrl;
  const list = new URL(submissionsUrl);
  const detail = new URL('/admin/publish/resource', list);
  detail.search = new URLSearchParams({
    id,
    face: list.searchParams.get('face') ?? 'personal',
    returnTo: list.pathname + list.search
  }).toString();
  return detail.href;
}

export function canAccessCommunityMarkets(
  status: LinkeeCommunityStatus | { enabled: false } | undefined,
  now = Date.now()
): boolean {
  // A permanent grant carries a far-future sentinel expiresAt that stays above `now`,
  // so this expiry gate passes for it without a special case; `permanent` is display-only.
  return !!(
    status?.enabled &&
    !status.reconnectRequired &&
    status.account &&
    status.expiresAt &&
    Date.parse(status.expiresAt) > now &&
    status.authorization?.state === 'verified'
  );
}

export class CommunityError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}
export class CommunityIdentityUntrusted extends CommunityError {
  constructor(readonly settingsUrl: string) {
    super(403, '社区尚未信任当前 KeeCo 身份，请联系运营方核验主机配置。');
  }
}
