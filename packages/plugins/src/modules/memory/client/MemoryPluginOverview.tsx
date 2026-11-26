import {
  PluginAccountRow,
  PluginConnectionSection
} from '@keeco/components/advanced/market/PluginAccountRow';
import { useState } from 'react';
import { MemoryManagementDialog } from './MemoryManagementDialog';
import { Link, useLocation } from 'react-router-dom';
import {
  ArrowRight,
  BookOpen,
  Boxes,
  Check,
  ChevronRight,
  Circle,
  CircleDot,
  Database,
  FileText,
  Layers3,
  Network,
  NotebookPen,
  Plug,
  SlidersHorizontal
} from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useMemoryLibraries } from '@keeco/plugins/memory/client';
import {
  linkeeMemConnection,
  memoryManagement,
  linkeeMemWorkspaceHref,
  type LibrarySection,
  type MemoryLibraryRegistration
} from '@keeco/plugins/memory/public';
import { usePluginMcpApprovals } from '@keeco/shared/hooks/usePluginMcpApprovals';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import './MemoryPluginOverview.css';

const areas = [
  {
    key: 'memories',
    name: '记忆',
    description: '检索已保存的事实、偏好和决定。',
    icon: NotebookPen
  },
  {
    key: 'passages',
    name: '文档',
    description: '浏览笔记和上传文件，定位原文片段。',
    icon: FileText
  },
  {
    key: 'graph',
    name: '关系图谱',
    description: '从一个实体出发，查看相关实体与关系。',
    icon: Network
  },
  { key: 'experiences', name: '经验', description: '回看任务中的做法和结果。', icon: Layers3 },
  {
    key: 'skills',
    name: '沉淀的技能',
    description: '查阅从经验整理出的可复用步骤。',
    icon: BookOpen
  }
] satisfies { key: LibrarySection; name: string; description: string; icon: typeof Database }[];

const states = {
  upgrade: ['检查已安装版本', '当前安装使用其他版本。请在管理中检查版本和连接设置。'],
  checking: ['正在读取连接状态', '正在核对当前安装的授权和可用工具。'],
  unknown: ['无法确认连接状态', '检查网络和当前账号的访问权限，然后重试。'],
  other: ['当前账号没有此记忆库', '可以在全部记忆库中查看属于自己的连接。'],
  authorize: ['连接独立记忆库', '核对服务地址并配置授权，然后启用插件。'],
  missing: ['独立记忆库等待授权', '客户端组件已启用，连接这个独立记忆库仍需授权。'],
  enable: ['授权已配置，等待启用', '启用插件后，宿主会连接服务并发现已授权的工具。'],
  transitioning: ['正在更新连接', '宿主正在处理插件状态变更。'],
  repair: ['需要检查连接', '打开连接设置，查看运行状态、服务地址和当前授权。'],
  restricted: [
    '服务已连接，内容访问受限',
    '当前工具授权未覆盖下方内容。可在连接设置中核对允许的操作。'
  ],
  ready: ['独立记忆库已连接', '打开记忆库，或直接进入下方已授权的内容。']
} as const;

function connectionState(row: MemoryLibraryRegistration, approved: boolean) {
  if (row.status === 'activating' || row.status === 'releasing') return 'transitioning';
  if (row.status === 'failed') return 'repair';
  if (row.canBrowse) return 'ready';
  if (row.availableToolCount !== undefined) return 'restricted';
  if (row.status === 'installed_disabled') return approved ? 'enable' : 'authorize';
  if (!approved && ['active', 'partially_active'].includes(row.status)) return 'missing';
  return 'repair';
}

export function MemoryPluginOverview({
  digest,
  installationIds,
  installed,
  onManage,
  busy
}: {
  digest: string;
  installationIds: string[];
  installed: boolean;
  onManage(): void;
  busy: boolean;
}) {
  const location = useLocation();
  const { libraries } = useMemoryLibraries(installationIds.length > 0);
  const row = libraries.data?.connections?.find((r) => installationIds.includes(r.installationId));
  const approvals = usePluginMcpApprovals(digest, row ? [row.installationId] : [], true);
  const bound = Boolean(row?.canBrowse || row?.availableToolCount !== undefined);
  const approved =
    bound ||
    Boolean(
      approvals.data?.some(
        (a) =>
          a.installationId === row?.installationId &&
          a.componentId === 'mcp:' + linkeeMemConnection.serverName &&
          a.packageDigest === digest &&
          a.status === 'approved'
      )
    );
  const [editing, setEditing] = useState(false);
  const navigation = {
    pluginCatalogSearch: capabilityHref(
      new URLSearchParams(location.search),
      { plugin: null, tab: null, external: null },
      ''
    )
  };
  let state: keyof typeof states;
  if (!installationIds.length) state = 'upgrade';
  else if (libraries.isError) state = 'unknown';
  else if (libraries.isPending) state = 'checking';
  else if (!row) state = 'other';
  else if (!bound && approvals.isError) state = 'unknown';
  else if (!bound && approvals.isPending) state = 'checking';
  else state = connectionState(row, approved);

  const [title, detail] = states[state];
  const steps = [copy('安装插件'), copy('授权服务'), copy('连接记忆库')];
  const complete = [installed, approved, bound];
  const current = complete.indexOf(false);
  const settings = () => (row ? setEditing(true) : onManage());
  return (
    <div className="memory-plugin-overview">
      {editing && row && (
        <MemoryManagementDialog
          key={row.installationId}
          target={{ kind: 'connection', connection: row }}
          onClose={() => setEditing(false)}
        />
      )}
      {installed && (
        <PluginConnectionSection title={copy('记忆库连接')}>
          <PluginAccountRow
            heading
            icon={<Database size={18} />}
            name={copy(title)}
            status={copy(detail)}
          >
            {state === 'ready' && row ? (
              <Link
                className="memory-plugin-primary"
                to={linkeeMemWorkspaceHref(row.installationId)}
                state={navigation}
              >
                {copy('打开记忆库')}
                <ArrowRight size={15} aria-hidden />
              </Link>
            ) : state === 'other' ? (
              <Link to={linkeeMemWorkspaceHref()} state={navigation}>
                {copy('全部记忆库')}
              </Link>
            ) : state === 'checking' ? null : state === 'unknown' ? (
              <Button
                onClick={() => {
                  void libraries.refetch();
                  if (row) void approvals.refetch();
                }}
              >
                {copy('重试')}
              </Button>
            ) : (
              <Button
                type="primary"
                disabled={busy}
                icon={<Plug size={15} aria-hidden />}
                onClick={settings}
              >
                {copy(state === 'authorize' ? '配置连接' : '连接设置')}
              </Button>
            )}
          </PluginAccountRow>
          <ol className="memory-plugin-progress" aria-label={copy('连接步骤')}>
            {steps.map((label, i) => {
              const Icon = complete[i]
                ? Check
                : i === current && state !== 'unknown' && state !== 'checking'
                  ? CircleDot
                  : Circle;
              return (
                <li
                  key={label}
                  data-complete={complete[i] || undefined}
                  aria-current={
                    i === current && state !== 'unknown' && state !== 'checking'
                      ? 'step'
                      : undefined
                  }
                >
                  <Icon size={14} aria-hidden />
                  {label}
                  {complete[i] && <span className="memory-plugin-sr">{copy('已完成')}</span>}
                </li>
              );
            })}
          </ol>
        </PluginConnectionSection>
      )}
      <div className="memory-plugin-columns">
        <section aria-labelledby="memory-plugin-areas">
          <div className="memory-plugin-section-title">
            <h2 id="memory-plugin-areas">{copy('独立记忆库内容')}</h2>
            <Link to={linkeeMemWorkspaceHref()} state={navigation}>
              {copy('全部记忆库')}
              <ChevronRight size={14} aria-hidden />
            </Link>
          </div>
          <ul className="memory-plugin-areas">
            {areas.map(({ key, name, description, icon: Icon }) => {
              const available =
                row?.canBrowse && !libraries.isError && row.access.sections.includes(key);
              const content = (
                <>
                  <span className="memory-area-icon">
                    <Icon size={18} aria-hidden />
                  </span>
                  <span>
                    <strong>{copy(name)}</strong>
                    <small>{copy(description)}</small>
                  </span>
                  {available ? (
                    <ChevronRight size={15} aria-hidden />
                  ) : bound ? (
                    <small>{copy('未开放')}</small>
                  ) : null}
                </>
              );
              return (
                <li key={key}>
                  {available ? (
                    <Link to={linkeeMemWorkspaceHref(row.installationId, key)} state={navigation}>
                      {content}
                    </Link>
                  ) : (
                    <div>{content}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
        <section className="memory-plugin-service" aria-labelledby="memory-plugin-service">
          <h2 id="memory-plugin-service">{copy('MCP 服务')}</h2>
          <div className="memory-plugin-service-box">
            <strong>
              <Boxes size={17} aria-hidden />
              {copy('独立记忆库连接')}
            </strong>
            <dl>
              <dt>{copy('服务主机')}</dt>
              <dd>{row?.serverOrigin ?? copy('待确认')}</dd>
              <dt>{copy('可用工具')}</dt>
              <dd>
                {bound && row?.availableToolCount !== undefined
                  ? row.availableToolCount
                  : copy('连接后发现')}
              </dd>
            </dl>
            {row && state === 'ready' && (
              <Button
                type="link"
                size="small"
                icon={<SlidersHorizontal size={14} aria-hidden />}
                onClick={settings}
              >
                {copy('连接设置')}
              </Button>
            )}
          </div>
          <div className="memory-plugin-host">
            <Link to={memoryManagement.href}>
              {copy('KeeCo 内置记忆')}
              <ChevronRight size={14} aria-hidden />
            </Link>
            <p>{copy('管理 KeeCo 会话使用的记忆文档。')}</p>
          </div>
        </section>
      </div>
    </div>
  );
}
