import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Building2, Users } from 'lucide-react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { authApi } from '@keeco/shared/api/endpoints';
import { useAuth } from '@keeco/shared/auth/useCurrentUser';

import '@keeco/components/advanced/auth/AccountWorkContexts.css';
const stateLabels = { active: '已加入', invited: '待加入', suspended: '已暂停', left: '已退出' };

/** Display only memberships owned by the authenticated account. */
export function AccountWorkContexts({ action }: { action?: ReactNode } = {}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  const contexts = useQuery({
    queryKey: ['auth', 'workContexts', user?.id],
    queryFn: authApi.workContexts,
    enabled: Boolean(user),
    retry: false
  });
  return (
    <section
      className="settings-detail-section account-work-contexts"
      aria-label={interfaceCopy('企业与团队')}
    >
      <div className="settings-detail-heading">
        <h2>
          <Building2 size={19} aria-hidden />
          {interfaceCopy('企业与团队')}
        </h2>
        {action}
      </div>
      {contexts.isLoading ? (
        <StatusNotice as="p" tone="loading" className="settings-detail-help" role="status">
          {interfaceCopy('正在读取企业与团队…')}
        </StatusNotice>
      ) : null}
      {contexts.isError ? (
        <LoadFailure title={interfaceCopy('企业与团队读取失败。')} onRetry={contexts.refetch} />
      ) : null}
      {!contexts.isError &&
        contexts.data?.contexts
          .filter((context) => context.kind === 'organization' || context.kind === 'team')
          .map((context) => (
            <div className="account-membership-row" key={context.id}>
              {context.kind === 'team' ? (
                <Users size={22} aria-hidden />
              ) : (
                <Building2 size={22} aria-hidden />
              )}
              <div className="account-membership-name">
                <strong>{context.name}</strong>
                {context.teams?.length ? (
                  <small>{context.teams.map((team) => team.name).join('、')}</small>
                ) : null}
              </div>
              <span className="settings-status" data-state={context.state}>
                {interfaceCopy(stateLabels[context.state])}
              </span>
            </div>
          ))}
      {!contexts.isError &&
      contexts.data &&
      !contexts.data.contexts.some(
        (context) => context.kind === 'organization' || context.kind === 'team'
      ) ? (
        <StatusNotice as="p" tone="neutral">
          {interfaceCopy('尚未加入企业或团队。')}
        </StatusNotice>
      ) : null}
    </section>
  );
}
