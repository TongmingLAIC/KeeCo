import { useEffect, useState } from 'react';
import type { LinkeeCommunityStatus as CommunityStatus } from '@keeco/contracts';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';

export const hubNames = {
  plugins: '灵玑 PluginHub',
  agents: '灵玑 AgentHub',
  skills: '灵玑 SkillHub',
  mcp: '灵玑社区'
} as const;
export type HubKind = keyof typeof hubNames;
export type Connection = CommunityStatus | { enabled: false };
export const communityPath = '/api/v1/linkee-community';
export function useCommunityConnection(enabled = true) {
  const { user } = useAuth();
  return useQuery<Connection>({
    queryKey: ['linkee-community', authSubjectId(user), user?.tenantId],
    enabled: !!user && enabled,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.enabled && query.state.data.authorizationRequest
        ? 3000
        : query.state.data?.enabled && query.state.data.account
          ? 60000
          : false,
    queryFn: ({ signal }) => apiGet<Connection>(communityPath, { signal })
  });
}

export function useCommunityTime() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

export function connectionPhase(status: CommunityStatus, now: number) {
  if (status.reconnectRequired) return 'reconnect';
  if (!status.account) return 'unpaired';
  if (status.expiresAt && Date.parse(status.expiresAt) <= now) return 'expired';
  if (status.authorization?.state !== 'verified') return 'unavailable';
  return status.authorization.canPublish ? 'active' : 'profile';
}

export function canContribute(status: CommunityStatus, category: HubKind, now: number) {
  return (
    category !== 'mcp' &&
    connectionPhase(status, now) === 'active' &&
    status.authorization.state === 'verified' &&
    status.authorization.scopes.includes(
      category === 'skills' ? 'skills:publish' : 'capabilities:submit'
    )
  );
}
