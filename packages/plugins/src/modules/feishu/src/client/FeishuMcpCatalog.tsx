import { useId, useState, type ReactNode } from 'react';
import {
  ChevronRight,
  ClipboardList,
  SlidersHorizontal,
  SquarePen,
  TriangleAlert
} from 'lucide-react';
import {
  operationScopes,
  type FeishuMcpCatalogItem,
  type FeishuPermissionReport
} from '@keeco/contracts';
import {
  Button,
  InlineTabs,
  ListItemButton,
  Modal,
  Select,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import './FeishuMcpCatalog.css';

const pageSize = 6;
type Account = NonNullable<FeishuPermissionReport['account']>;
type Actions = {
  automatic: boolean;
  disabled: boolean;
  onEnable(tool: FeishuMcpCatalogItem): void;
  onDisable(tool: FeishuMcpCatalogItem): void;
};

export function catalogEntries(tools: readonly FeishuMcpCatalogItem[], account: Account) {
  const blocked = new Set(account.disabledModules);
  return tools.map((tool) => {
    const scopes = operationScopes(
      { requiredScopes: [], requiredScopeAlternatives: tool.scopes },
      account.scopes
    );
    const missing = scopes.filter((scope) => !account.scopes.includes(scope));
    const excluded = blocked.has(tool.id);
    const state: 'missing' | 'disabled' | 'ready' = missing.length
      ? 'missing'
      : excluded
        ? 'disabled'
        : 'ready';
    return { tool, scopes, missing, state, excluded };
  });
}

type Entry = ReturnType<typeof catalogEntries>[number];

export function catalogSummary(entries: Entry[]) {
  return copy('{{count}} / {{total}} 项可调用', {
    count: entries.filter((row) => row.state === 'ready').length,
    total: entries.length
  });
}

function ToolRow({
  entry,
  account,
  risk,
  status,
  automatic,
  disabled,
  onEnable,
  onDisable
}: Actions & {
  entry: Entry;
  account: string;
  risk: string;
  status: string;
}) {
  const [open, setOpen] = useState(false);
  const descriptionId = useId();
  const { tool, scopes, missing, state, excluded } = entry;
  const ready = state === 'ready';
  const needsGrant = missing.length > 0;
  const highRisk = tool.risk === 'high-risk-write';
  const Icon = highRisk ? TriangleAlert : tool.risk === 'write' ? SquarePen : ClipboardList;
  const domain = tool.serviceTitle || tool.service;
  const title = ready
    ? tool.title
    : copy(needsGrant ? '授权「{{name}}」' : '启用「{{name}}」', { name: tool.title });
  const exclude = automatic && needsGrant;
  const symbol = (
    <span className="feishu-mcp-symbol">
      <Icon size={18} aria-hidden />
    </span>
  );
  return (
    <li>
      <ListItemButton
        variant="row"
        className="feishu-mcp-trigger"
        data-risk={tool.risk}
        aria-label={copy('查看{{v0}}详情', { v0: tool.title })}
        aria-describedby={descriptionId}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <span className="feishu-mcp-row">
          {symbol}
          <span className="feishu-mcp-description" id={descriptionId}>
            <strong>{tool.title}</strong>
            <small>
              {domain} · <span>{risk}</span>
              {exclude && excluded && ' · ' + copy('已停用')}
            </small>
            <span className="feishu-mcp-state" data-state={state}>
              {status}
            </span>
          </span>
          <ChevronRight size={16} aria-hidden />
        </span>
      </ListItemButton>
      <Modal
        open={open}
        title={<span className="feishu-permission-title">{title}</span>}
        mobileCentered
        rootClassName="feishu-mcp-review-dialog"
        overlaySize="picker"
        destroyOnHidden
        onCancel={() => setOpen(false)}
        footer={
          <div className="feishu-mcp-footer">
            {!excluded && (
              <span>
                <Button
                  type="text"
                  inline
                  disabled={disabled}
                  danger={ready}
                  aria-label={copy(exclude ? '从自动使用中排除「{{name}}」' : '停用「{{name}}」', {
                    name: tool.title
                  })}
                  onClick={() => {
                    setOpen(false);
                    onDisable(tool);
                  }}
                >
                  {copy(exclude ? '排除自动使用' : '停用')}
                </Button>
              </span>
            )}
            <Button autoInsertSpace={false} variant="outlined" onClick={() => setOpen(false)}>
              {copy(ready ? '关闭' : '取消')}
            </Button>
            {!ready && (
              <Button
                type="primary"
                disabled={disabled}
                onClick={() => {
                  setOpen(false);
                  onEnable(tool);
                }}
              >
                {copy(needsGrant ? '前往授权' : '在 KeeCo 启用')}
              </Button>
            )}
          </div>
        }
      >
        <div className="feishu-mcp-review" data-risk={tool.risk}>
          <div className="feishu-mcp-identity">
            {symbol}
            <div>
              <strong>
                {domain} · {risk}
              </strong>
              <small>{tool.name}</small>
            </div>
          </div>
          <p>
            {ready
              ? account + ' · ' + status
              : copy(
                  exclude
                    ? '为「{{account}}」补充飞书权限并启用此工具。'
                    : '仅为「{{account}}」启用此工具。',
                  { account }
                )}
          </p>
          <div>
            <strong>{copy(needsGrant ? '需要补充的飞书权限' : '已具备的飞书权限')}</strong>
            <ul>
              {(needsGrant ? missing : scopes).map((scope) => (
                <li key={scope}>{scope}</li>
              ))}
            </ul>
          </div>
          {highRisk ? (
            <StatusNotice as="p" tone="warning">
              {copy(
                ready
                  ? '高风险操作可能删除数据、向外发送信息或更改他人权限。'
                  : '高风险操作可能删除数据、向外发送信息或更改他人权限。请确认允许智能体使用此工具。'
              )}
            </StatusNotice>
          ) : (
            tool.risk === 'write' && <p>{copy('此工具可以在飞书中创建或修改内容。')}</p>
          )}
          {exclude && (
            <small>
              {copy('补充授权后，使用相同权限的其他 MCP 工具也会自动可用，手动停用的工具除外。')}
            </small>
          )}
        </div>
      </Modal>
    </li>
  );
}

export function FeishuMcpCatalog({
  entries,
  account,
  groups,
  ...actions
}: Actions & { entries: Entry[]; account: string; groups: ReactNode }) {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [risk, setRisk] = useState('all');
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(0);
  const [tab, setTab] = useState('catalog');
  const filterId = useId();
  const terms = search.trim().toLowerCase().split(/\s+/);
  const statuses = { ready: copy('可调用'), missing: copy('待授权'), disabled: copy('已停用') };
  const risks = { read: copy('只读'), write: copy('写入'), 'high-risk-write': copy('高风险写入') };
  const matches = entries.filter(({ tool, state, excluded }) => {
    if (
      status !== 'all' &&
      status !== state &&
      !(status === 'disabled' && actions.automatic && excluded)
    )
      return false;
    if (risk !== 'all' && risk !== tool.risk) return false;
    const haystack = [tool.name, tool.title, tool.service, tool.serviceTitle, ...tool.scopes.flat()]
      .join(' ')
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
  const total = Math.ceil(matches.length / pageSize);
  const current = Math.min(page, Math.max(0, total - 1));
  const activeFilters = Number(status !== 'all') + Number(risk !== 'all');
  const catalog = (
    <>
      <div className="feishu-mcp-toolbar" data-expanded={expanded}>
        <UnifiedSearchInput
          placeholder={copy('搜索工具、业务领域或权限')}
          value={search}
          onChange={(value) => {
            setSearch(value);
            setPage(0);
          }}
        />
        <div className="feishu-mcp-filter-toggle">
          <Button
            aria-expanded={expanded}
            aria-controls={filterId}
            icon={<SlidersHorizontal size={16} />}
            onClick={() => setExpanded(!expanded)}
          >
            {copy('筛选')}
            {activeFilters ? ' · ' + activeFilters : ''}
          </Button>
        </div>
        <div className="feishu-mcp-filters" id={filterId}>
          <Select
            aria-label={copy('授权状态')}
            value={status}
            onChange={(value) => {
              setStatus(value);
              setPage(0);
            }}
            options={Object.entries({ all: copy('全部状态'), ...statuses }).map(
              ([value, label]) => ({ value, label })
            )}
          />
          <Select
            aria-label={copy('操作类型')}
            value={risk}
            onChange={(value) => {
              setRisk(value);
              setPage(0);
            }}
            options={Object.entries({ all: copy('全部类型'), ...risks }).map(([value, label]) => ({
              value,
              label
            }))}
          />
        </div>
      </div>
      {!matches.length ? (
        <StatusNotice as="p" tone="neutral">
          {copy('没有匹配的工具，请调整关键词或筛选条件。')}
          <Button
            type="link"
            onClick={() => {
              setSearch('');
              setRisk('all');
              setStatus('all');
              setPage(0);
            }}
          >
            {copy('清除筛选')}
          </Button>
        </StatusNotice>
      ) : (
        <ul className="feishu-mcp-tools">
          {matches.slice(current * pageSize, (current + 1) * pageSize).map((entry) => (
            <ToolRow
              key={JSON.stringify([entry, actions.automatic])}
              entry={entry}
              account={account}
              risk={risks[entry.tool.risk]}
              status={statuses[entry.state]}
              {...actions}
            />
          ))}
        </ul>
      )}
      {total > 1 && (
        <div className="feishu-mcp-pages">
          <Button variant="outlined" disabled={!current} onClick={() => setPage(current - 1)}>
            {copy('上一页')}
          </Button>
          <span aria-live="polite">
            {copy('第 {{page}} 页，共 {{total}} 页', { page: current + 1, total })}
          </span>
          <Button
            variant="outlined"
            disabled={current + 1 >= total}
            onClick={() => setPage(current + 1)}
          >
            {copy('下一页')}
          </Button>
        </div>
      )}
    </>
  );
  return (
    <InlineTabs
      className="feishu-mcp-tabs"
      activeKey={tab}
      onChange={setTab}
      tabBarExtraContent={
        tab === 'catalog' && <span className="feishu-mcp-count">{catalogSummary(entries)}</span>
      }
      items={[
        { key: 'catalog', label: copy('开放工具'), children: catalog },
        { key: 'groups', label: copy('常用分组'), children: groups }
      ]}
    />
  );
}
