import { Building2, Globe, Puzzle } from 'lucide-react';
import type { CapabilityOrigin } from '@keeco/contracts';
import { Button, ContentState } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import noFailures from './artwork/noFailures.svg';
import './PluginFilterEmpty.css';

export function PluginFilterEmpty({
  source,
  status,
  hasSourcePlugins,
  canBrowseCommunity,
  openEnterprise,
  openCommunity,
  clear
}: {
  source: CapabilityOrigin | '';
  status: string;
  hasSourcePlugins: boolean;
  canBrowseCommunity: boolean;
  openEnterprise(): void;
  openCommunity(): void;
  clear(): void;
}) {
  const enterprise = source === 'enterprise';
  const community = source === 'community';
  const failed = status === 'failed';
  const heading = () => {
    if (failed) return copy('没有安装失败的插件');
    if (status === 'installed_disabled') return copy('没有已停用的插件');
    if (enterprise) return copy('当前账号暂无可用的企业{{v0}}', { v0: copy('插件') });
    if (community && !canBrowseCommunity) return copy('关联灵玑社区账号');
    if (status === 'not-installed' && hasSourcePlugins) return copy('这里的插件都已安装');
    return copy('没有符合条件的插件');
  };
  const icon = enterprise ? (
    <Building2 />
  ) : community ? (
    <Globe />
  ) : failed ? (
    <img alt="" src={noFailures} />
  ) : (
    <Puzzle />
  );
  return (
    <ContentState
      className="plugin-directory-empty plugin-filter-empty"
      icon={icon}
      title={heading()}
      description={
        enterprise
          ? copy('在织星中查看企业连接和已获授权的资源。')
          : community && !canBrowseCommunity
            ? copy('关联后可以浏览社区发布的插件。')
            : copy('试试其他来源或清除当前筛选条件。')
      }
      actions={
        enterprise ? (
          <Button presentation="catalog-filter-empty" onClick={openEnterprise}>
            {copy('查看企业连接')}
          </Button>
        ) : community ? (
          <Button presentation="catalog-filter-empty" onClick={openCommunity}>
            {canBrowseCommunity ? copy('浏览灵玑社区') : copy('关联社区账号')}
          </Button>
        ) : (
          <Button presentation="catalog-filter-empty" onClick={clear}>
            {copy('清除筛选')}
          </Button>
        )
      }
    />
  );
}
