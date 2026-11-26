export type LinkeeCommunityAuthorization =
  | { state: 'unchecked' | 'unavailable' }
  | { state: 'verified'; canPublish: boolean; scopes: string[] };

export type LinkeeCommunityStatus = {
  enabled: true;
  authorization: LinkeeCommunityAuthorization;
  settingsUrl: string;
  authorizationRequest: { url: string; expiresAt: string } | null;
  authorizationNotice: 'expired' | 'denied' | null;
  reconnectRequired: boolean;
  account: { id: string; username: string } | null;
  expiresAt: string | null;
  credentialStorage: boolean;
  attribution: string;
};
