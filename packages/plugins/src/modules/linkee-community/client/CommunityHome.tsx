import {
  PluginConnectionCard,
  PluginConnectionOverview,
  PluginConnectionSection,
  PluginConnectionMessage
} from '@keeco/components/advanced/market/PluginAccountRow';
import { useContext, useState } from 'react';
import { ArrowRight, Link2 } from 'lucide-react';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { Link } from 'react-router-dom';
import { Button } from '@keeco/components/basic';
import { canAccessCommunityMarkets } from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { CommunityAuthorization, communityGuidance } from './CommunityAuthorization';
import { connectionPhase, useCommunityConnection, useCommunityTime } from './connection';

const markets = [
  {
    key: 'skills',
    hub: 'SkillHub',
    label: '技能',
    icon: 'skill',
    description: '查找和复用技能包'
  },
  {
    key: 'plugins',
    hub: 'PluginHub',
    label: '插件',
    icon: 'plugin',
    description: '发现扩展工具与服务连接'
  },
  {
    key: 'agents',
    hub: 'AgentHub',
    label: '智能体',
    icon: 'agent',
    description: '查找面向具体任务的智能体'
  }
] as const;

export function CommunityMarkets() {
  const { data: status, isSuccess } = useCommunityConnection(false);
  const now = useCommunityTime();
  if (!isSuccess || !status?.enabled) return null;
  const canBrowse = canAccessCommunityMarkets(status, now);
  return (
    <nav key="markets" className="community-markets" aria-label={copy('社区市场')}>
      <h2>{copy('社区市场')}</h2>
      <ul>
        {markets.map(({ key, label, hub, icon, description }) => {
          const content = (
            <>
              <SpectrumIcon name={icon} size={32} />
              <span>
                <strong>{copy(label)}</strong>
                <small>{hub}</small>
                <span className="community-market-description">{copy(description)}</span>
              </span>
            </>
          );
          return (
            <li key={key}>
              {canBrowse ? (
                <Link className="community-market-row" to={'/market/' + key + '?view=community'}>
                  {content}
                  <ArrowRight size={16} aria-hidden />
                </Link>
              ) : (
                <div className="community-market-row" aria-disabled="true">
                  {content}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export function CommunityHome({ includeMarkets = true }: { includeMarkets?: boolean }) {
  const overview = useContext(PluginConnectionOverview);
  const introduction = !overview && (
    <section className="community-intro">
      <h2>{copy('关于灵玑社区')}</h2>
      <p>
        {copy(
          '灵玑社区是开发者分享 AI 技能、插件和智能体的地方。在 KeeCo 可以搜索三个社区市场，查看项目说明与版本，也可以把自己的作品提交社区审核。'
        )}
      </p>
    </section>
  );
  const [review, setReview] = useState(false);
  const connection = useCommunityConnection();
  const now = useCommunityTime();
  const status = connection.data;
  if (connection.isError || !status?.enabled)
    return (
      <div className="community-home">
        <PluginConnectionSection
          label={copy('账号与授权')}
          title={copy(overview ? '连接与授权' : '账号认证')}
        >
          <PluginConnectionMessage
            error={connection.isError}
            action={
              connection.isError && (
                <Button onClick={() => void connection.refetch()}>{copy('重试')}</Button>
              )
            }
          >
            {copy(
              connection.isError
                ? '无法读取社区授权状态'
                : !status
                  ? '正在读取社区授权状态'
                  : '启用灵玑社区后，可浏览三个市场并关联社区账号。'
            )}
          </PluginConnectionMessage>
        </PluginConnectionSection>
        {introduction}
      </div>
    );
  const linked = Boolean(status.account || status.reconnectRequired);
  const phase = connectionPhase(status, now);
  const label = copy(
    status.authorizationRequest ? '继续社区授权' : linked ? '管理社区授权' : '关联社区账号'
  );
  const connected = phase === 'active' || phase === 'profile';
  const hint = copy(
    status.authorizationRequest
      ? '网页授权中，请前往网页操作。'
      : !status.credentialStorage
        ? '凭据库尚未就绪。'
        : communityGuidance[phase]
  );
  const account = (
    <PluginConnectionSection key="account" label={copy('账号与授权')} title={copy('连接与授权')}>
      {overview ? (
        <PluginConnectionCard
          connected={connected}
          account={status.account?.username}
          status={
            status.authorizationRequest
              ? copy('待确认')
              : phase === 'expired' || phase === 'reconnect'
                ? copy('需要重新授权')
                : phase === 'unavailable'
                  ? copy('待确认')
                  : undefined
          }
          description={
            phase === 'unpaired' &&
            !status.authorizationRequest &&
            status.credentialStorage ? undefined : (
              <span role="status">{hint}</span>
            )
          }
          action={{
            label: status.authorizationRequest ? label : copy(linked ? '管理连接' : '连接账号'),
            onClick: () => setReview(true)
          }}
        />
      ) : (
        <div className="community-connection-summary">
          <span>
            <Link2 size={19} aria-hidden />
          </span>
          <div>
            <strong>{status.account?.username ?? copy('灵玑社区账号')}</strong>
            <p role="status">{hint}</p>
          </div>
          <Button variant="outlined" onClick={() => setReview(true)} aria-haspopup="dialog">
            {label}
          </Button>
        </div>
      )}
      {review && (
        <CommunityAuthorization
          key={JSON.stringify([status.attribution, status.account?.id, status.settingsUrl])}
          status={status}
          onClose={() => setReview(false)}
          now={now}
          reload={() => connection.refetch()}
        />
      )}
    </PluginConnectionSection>
  );
  return (
    <div className="community-home">
      {account}
      {includeMarkets && <CommunityMarkets />}
      {introduction}
    </div>
  );
}
