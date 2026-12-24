import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AudioLines,
  Blocks,
  BookUser,
  Bot,
  Boxes,
  Cpu,
  ExternalLink,
  LineChart,
  ReceiptText,
  RefreshCw,
  Server,
  Sparkles,
  UsersRound,
  Workflow
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Alert, Button, UnifiedSearchInput } from '@keeco/components/basic';
import {
  enterpriseCapabilityKinds,
  type AccountResourceCatalog,
  type AccountResourceCatalogEntry,
  type EnterpriseCapabilityKind
} from '@keeco/contracts';
import { CapabilityEmpty, CapabilityStatus } from '../plugins/capabilities/CapabilityDirectory';
import {
  accountResourceCatalogOptions,
  accountResourceDisplay,
  isResourceConnectionAvailable,
  type ResourceConnection
} from '@keeco/shared/api/accountResourceCatalog';
import './ConnectedEnterpriseCards.css';

/** Known grant lists. Models and agents are always offered; any other array on
 * the catalog — skills, plugins, workflows, or a later kind — joins the same row. */
const RESOURCE_KINDS: { key: string; label: string; Icon: LucideIcon }[] = [
  { key: 'models', label: '模型', Icon: Cpu },
  { key: 'speechModels', label: '语音模型', Icon: AudioLines },
  { key: 'agents', label: '智能体', Icon: Bot },
  { key: 'skills', label: '技能', Icon: Sparkles },
  { key: 'plugins', label: '插件', Icon: Blocks },
  { key: 'workflows', label: '工作流', Icon: Workflow },
  { key: 'mcp', label: 'MCP 服务', Icon: Server },
  { key: 'directories', label: '企业通讯录', Icon: BookUser },
  { key: 'agentGroups', label: '智能体群', Icon: UsersRound }
];

function resourceGroups(resources: AccountResourceCatalog | undefined, enterpriseId?: string) {
  const record = Object.fromEntries(
    Object.entries(resources ?? {}).filter(([, items]) => Array.isArray(items))
  ) as Record<string, AccountResourceCatalogEntry[]>;
  const known = new Set(RESOURCE_KINDS.map((kind) => kind.key));
  const keys = [
    ...RESOURCE_KINDS.map((kind) => kind.key),
    ...Object.keys(record).filter((key) => Array.isArray(record[key]) && !known.has(key))
  ];
  return keys
    .filter((key) => key === 'models' || key === 'agents' || Array.isArray(record[key]))
    .map((key) => {
      const meta = RESOURCE_KINDS.find((kind) => kind.key === key);
      return {
        key,
        label: meta?.label ?? '其他资源',
        Icon: meta?.Icon ?? Boxes,
        items: (record[key] ?? []).filter(
          (item) => !enterpriseId || item.source?.id === enterpriseId
        )
      };
    });
}

export function EnterpriseUsageLinks({ baseUrl, name }: { baseUrl: string; name: string }) {
  const serviceUrl = baseUrl.replace(/\/+$/, '');
  return (
    <>
      <Button
        size="small"
        variant="outlined"
        href={serviceUrl + '/profile/token'}
        target="_blank"
        rel="noopener noreferrer"
        icon={<LineChart size={15} />}
        aria-label={interfaceCopy('在企业服务查看{{v0}}的 Token 用量', { v0: name })}
      >
        {interfaceCopy('Token 用量')}
        <ExternalLink size={12} aria-hidden />
      </Button>
      <Button
        size="small"
        variant="outlined"
        href={serviceUrl + '/profile/billing'}
        target="_blank"
        rel="noopener noreferrer"
        icon={<ReceiptText size={15} />}
        aria-label={interfaceCopy('在企业服务查看{{v0}}的费用账单', { v0: name })}
      >
        {interfaceCopy('费用账单')}
        <ExternalLink size={12} aria-hidden />
      </Button>
    </>
  );
}

/** Enterprise resources are a read-only projection of this service's grants. */
export function ConnectedEnterpriseCards({
  connection,
  headerChrome = true
}: {
  connection: ResourceConnection;
  /** The connection header already shows the service address and billing links. */
  headerChrome?: boolean;
}) {
  const language = useInterfaceLanguage();
  const [selected, setSelected] = useState<string>();
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('models');
  const connected = isResourceConnectionAvailable(connection);
  const catalog = useQuery({
    ...accountResourceCatalogOptions(connection),
    enabled: connected
  });
  const enterprises = connection.enterprises ?? [];
  const enterprise = enterprises.find((item) => item.id === selected) ?? enterprises[0];
  // Failed refreshes must not present a cached grant as currently available.
  const resources = connected && !catalog.isError ? catalog.data : undefined;
  const groups = resourceGroups(resources, enterprise?.id);
  const active = groups.find((group) => group.key === kind) ?? groups[0];
  const access = (key: string) =>
    enterpriseCapabilityKinds.some((kind) => kind === key)
      ? resources?.enterpriseCatalog?.[key as EnterpriseCapabilityKind]
      : undefined;
  const catalogUnavailable = (key: string) =>
    Boolean(enterprise && access(key)?.unavailable?.includes(enterprise.id));
  const catalogDenied = (key: string) =>
    Boolean(enterprise && access(key)?.denied?.includes(enterprise.id));
  const items = (active?.items ?? [])
    .map((item) => accountResourceDisplay(item, language))
    .filter((item) =>
      [item.name, item.providerName, item.description]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase())
    );
  return (
    <div className="connected-enterprise-directory cap-page">
      {headerChrome && (
        <div className="enterprise-service-address">
          <span className="enterprise-service-kicker">{interfaceCopy('企业服务')}</span>
          <span className="enterprise-service-url">{connection.baseUrl}</span>
          <CapabilityStatus tone={connected ? 'success' : 'warning'}>
            {connected
              ? interfaceCopy('已连接')
              : connection.state === 'revoked'
                ? interfaceCopy('已撤销')
                : interfaceCopy('暂不可用')}
          </CapabilityStatus>
        </div>
      )}
      {!enterprise ? (
        <CapabilityEmpty title={interfaceCopy('暂无连接的企业')}>
          {connected
            ? interfaceCopy('此账号尚未加入企业。')
            : interfaceCopy('连接恢复后可查看企业资源。')}
        </CapabilityEmpty>
      ) : (
        <div className="enterprise-resource-board">
          <section
            className="enterprise-resource-stage"
            aria-label={interfaceCopy('{{v0}}授权资源', { v0: enterprise.name })}
          >
            {enterprises.length > 1 && (
              <div
                className="enterprise-multi-switch tm-option-switch"
                role="group"
                aria-label={interfaceCopy('连接的企业')}
              >
                {enterprises.map((item) => (
                  <Button
                    htmlType="button"
                    key={item.id}
                    variant="outlined"
                    aria-pressed={enterprise.id === item.id}
                    onClick={() => {
                      setSelected(item.id);
                      setSearch('');
                      setKind('models');
                    }}
                  >
                    {item.name}
                  </Button>
                ))}
              </div>
            )}
            <div className="enterprise-resource-toolbar">
              <div
                className="enterprise-resource-kinds tm-option-tags"
                role="group"
                aria-label={interfaceCopy('资源类型')}
              >
                {groups.map((group) => {
                  const Icon = group.Icon;
                  return (
                    <Button
                      htmlType="button"
                      key={group.key}
                      variant="outlined"
                      aria-pressed={active?.key === group.key}
                      onClick={() => setKind(group.key)}
                    >
                      <Icon size={16} aria-hidden />
                      {interfaceCopy(group.label)}
                      <small>
                        {resources && !catalogUnavailable(group.key) && !catalogDenied(group.key)
                          ? group.items.length
                          : '—'}
                      </small>
                    </Button>
                  );
                })}
              </div>
              <div className="enterprise-resource-search">
                <UnifiedSearchInput
                  aria-label={interfaceCopy('搜索{{v0}}授权资源', { v0: enterprise.name })}
                  placeholder={interfaceCopy('搜索资源名称或提供方')}
                  value={search}
                  onChange={setSearch}
                  allowClear
                />
              </div>
              <div className="enterprise-service-actions">
                {headerChrome && connected && (
                  <EnterpriseUsageLinks baseUrl={connection.baseUrl} name={enterprise.name} />
                )}
                <Button
                  size="small"
                  variant="outlined"
                  aria-label={interfaceCopy('刷新{{v0}}资源', { v0: enterprise.name })}
                  icon={<RefreshCw size={15} />}
                  loading={catalog.isRefetching}
                  disabled={!connected || catalog.isPending}
                  onClick={() => void catalog.refetch()}
                />
              </div>
            </div>
            {!connected ? (
              <Alert type="warning" title={interfaceCopy('连接恢复后可查看企业资源。')} />
            ) : catalog.isError || (active && catalogUnavailable(active.key)) ? (
              <Alert
                type="warning"
                title={interfaceCopy('授权资源暂时无法读取')}
                action={
                  <Button variant="outlined" onClick={() => void catalog.refetch()}>
                    {interfaceCopy('重试')}
                  </Button>
                }
              />
            ) : !resources ? (
              <ContentState busy title={interfaceCopy('正在读取授权资源…')} />
            ) : active && catalogDenied(active.key) ? (
              <ContentState
                tone="warning"
                title={interfaceCopy('当前账号缺少企业{{v0}}的查看权限', {
                  v0: interfaceCopy(active.label)
                })}
                description={interfaceCopy('请联系企业管理员确认当前账号的访问权限。')}
              />
            ) : items.length ? (
              <ul className="enterprise-resource-list">
                {items.map((item) => {
                  const Icon = active?.Icon ?? Boxes;
                  return (
                    <li key={item.id} className="cap-row">
                      <span className="cap-group-icon">
                        <Icon size={19} aria-hidden />
                      </span>
                      <div className="connection-resource-copy">
                        <strong>{item.name}</strong>
                        {item.providerName && <span>{item.providerName}</span>}
                      </div>
                      <CapabilityStatus tone="success">{interfaceCopy('已授权')}</CapabilityStatus>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <CapabilityEmpty
                title={
                  search
                    ? interfaceCopy('没有匹配的资源')
                    : interfaceCopy('暂无获授权的{{v0}}', {
                        v0: interfaceCopy(active?.label ?? '资源')
                      })
                }
              />
            )}
          </section>
        </div>
      )}
    </div>
  );
}
