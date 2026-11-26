import {
  PluginConnectionSection,
  PluginConnectionMessage
} from '@keeco/components/advanced/market/PluginAccountRow';
import { ArrowRight } from 'lucide-react';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { Link } from 'react-router-dom';
import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { CommunityAuthorization } from './CommunityAuthorization';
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

export function CommunityHome() {
  const introduction = (
    <section className="community-intro">
      <h2>{copy('关于灵玑社区')}</h2>
      <p>
        {copy(
          '灵玑社区是开发者分享 AI 技能、插件和智能体的地方。在 KeeCo 可以搜索三个社区市场，查看项目说明与版本，也可以把自己的作品提交社区审核。'
        )}
      </p>
    </section>
  );
  const connection = useCommunityConnection();
  const now = useCommunityTime();
  const status = connection.data;
  if (connection.isError || !status?.enabled)
    return (
      <div className="community-home">
        <PluginConnectionSection label={copy('账号与授权')} title={copy('账号认证')}>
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
  const directory = (
    <nav key="markets" className="community-markets" aria-label={copy('社区市场')}>
      <h2>{copy('社区市场')}</h2>
      <ul>
        {markets.map(({ key, label, hub, icon, description }) => (
          <li key={key}>
            <Link to={'/market/' + key + '?view=community'}>
              <SpectrumIcon name={icon} size={32} />
              <span>
                <strong>{copy(label)}</strong>
                <small>{hub}</small>
                <span className="community-market-description">{copy(description)}</span>
              </span>
              <ArrowRight size={16} aria-hidden />
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
  const account = (
    <PluginConnectionSection key="account" label={copy('账号与授权')} title={copy('账号认证')}>
      <CommunityAuthorization
        pluginView
        key={JSON.stringify([status.attribution, status.account?.id, status.settingsUrl])}
        status={status}
        now={now}
        reload={() => connection.refetch()}
      />
    </PluginConnectionSection>
  );
  const active = connectionPhase(status, now) === 'active';
  return (
    <div className="community-home">
      {active ? directory : account}
      {active ? account : directory}
      {introduction}
    </div>
  );
}
