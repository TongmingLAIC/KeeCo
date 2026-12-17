export { AuthContext, type AuthUser } from './AuthContext';
export { useCurrentUser, useAuth } from './useCurrentUser';
export { useCan } from './useCan';

export { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';

export { AUTH_PROCESSING_PATH, oauthCallbackPath, type OAuthProvider } from './authProcessing';
export {
  clearLoginContexts,
  currentLoginSurface,
  loginCandidateKey,
  loginIntentPath,
  loginLandingPath,
  preferredLoginCandidate,
  loginSurfaceFromPath,
  readLoginContexts,
  storeLoginContexts,
  LOGIN_CONTINUE_PATH,
  LOGIN_INTENT_QUERY,
  UNIFIED_LOGIN_PATH
} from './loginFlow';
export { rolePermissions, hasPermission, primaryRole, type Permission } from './rbac';
