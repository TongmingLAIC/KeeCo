import { useContext } from 'react';
import { AuthContext, type AuthUser } from './AuthContext';

export function useCurrentUser(): AuthUser | null {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useCurrentUser 必须在 <AuthProvider> 内使用');
  }
  return ctx.user;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth 必须在 <AuthProvider> 内使用');
  }
  return ctx;
}
