import type { CatalogOverview } from '@keeco/shared/pluginUI/catalogDetail';
import { useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  ArrowLeft,
  BookOpen,
  ChartColumn,
  CheckCheck,
  ChevronRight,
  ClipboardCheck,
  Database,
  FileCode2,
  Files,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  HardDrive,
  Layers,
  LayoutGrid,
  Link2,
  ListFilter,
  MessageSquare,
  Mic,
  Network,
  NotebookText,
  PanelTop,
  PenLine,
  Plug,
  Puzzle,
  RefreshCw,
  ScanLine,
  Search,
  Send,
  Settings,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  SquareTerminal,
  Users,
  Workflow,
  type LucideIcon
} from 'lucide-react';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { Button, IconButton, ListItemButton, Modal } from '@keeco/components/basic';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { CapabilityListSkeleton } from '@keeco/components/advanced/market/CapabilityList';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import {
  guideSections,
  loadPluginGuides,
  type GuideItem,
  type PluginGuide
} from '@keeco/plugins/catalog/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useRouteReturn } from '@keeco/shared/hooks/useRouteReturn';
import { pluginCatalogKey } from '../pluginDirectory';
import { packageOrigin } from '../capabilityOrigin';
import { PluginCatalogStatus } from '../PluginCatalogStatus';
import agentCreator from '@keeco/plugins/authoring/agent-creator/icon.svg';
import agentOptimizer from '@keeco/plugins/authoring/agent-optimizer/icon.svg';
import skillCreator from '@keeco/plugins/authoring/skill-creator/icon.svg';
import skillOptimizer from '@keeco/plugins/authoring/skill-optimizer/icon.svg';
import chartMark from '@keeco/shared/assets/spectrum/chart-24.svg';
import skillMark from '@keeco/shared/assets/spectrum/skill-24.svg';
import mcpMark from '@keeco/shared/assets/spectrum/mcp-24.svg';
import pluginMark from '@keeco/shared/assets/spectrum/plugin-24.svg';
import { PluginMark } from '../PluginLibraryMark';
import type { PluginPackage } from '../pluginLibraryPresentation';
import './PluginGuide.css';

const catalog = '/market/plugins';
export const guideHref = (section = 'all', key?: string) =>
  catalog + '?' + new URLSearchParams({ guide: section, ...(key && { entry: key }) });
const sectionIcons: Record<string, LucideIcon> = {
  linkee: Layers,
  builtin: LayoutGrid,
  integrations: Plug,
  device: Smartphone,
  commands: SquareTerminal,
  host: HardDrive,
  children: Puzzle,
  platform: Settings
};
const featureIcons: Record<string, LucideIcon[]> = {
  'linkee-community': [Search, Link2, Send],
  memory: [Search, NotebookText, Users],
  klein: [ScanLine, Workflow, Puzzle],
  appweave: [ScanLine, Network, Sparkles],
  data: [Database, Search, BookOpen],
  starmap: [Network, Smartphone, ShieldCheck],
  'keeco-creation': [Sparkles, Files, CheckCheck],
  monitor: [ChartColumn, Activity, SquareTerminal],
  documents: [FileText, FileSpreadsheet, PanelTop],
  'knowledge-subscription': [Globe, SlidersHorizontal, FileText],
  whiteboard: [PenLine, Share2, Layers],
  meeting: [Mic, MessageSquare, ClipboardCheck],
  github: [FolderOpen, RefreshCw, FileCode2]
};
function guideIcons(entry: PluginGuide) {
  if (featureIcons[entry.key]) return featureIcons[entry.key];
  if (entry.section === 'integrations') return [Search, Link2, Send];
  if (entry.section === 'device') return [Smartphone, ListFilter, ShieldCheck];
  if (entry.section === 'children' || entry.section === 'platform')
    return [Layers, Workflow, ClipboardCheck];
  return [LayoutGrid, SlidersHorizontal, ClipboardCheck];
}

export function useGuides(enabled = true) {
  return useQuery({
    queryKey: ['plugin-guides'],
    queryFn: loadPluginGuides,
    staleTime: Infinity,
    enabled
  });
}

export function catalogKey(pkg: PluginPackage) {
  return packageOrigin(pkg) === 'builtin' ? pluginCatalogKey(pkg) : undefined;
}

export function GuideExample({
  example,
  action
}: {
  example: GuideItem;
  action?: React.ReactNode;
}) {
  return (
    <section className="plugin-feature-overview plugin-guide-example">
      <header>
        <h2>{copy('使用示例')}</h2>
        {action}
      </header>
      <div>
        <FileText size={20} aria-hidden />
        <div>
          <strong>{example.title}</strong>
          <p>{example.description}</p>
        </div>
      </div>
    </section>
  );
}

const hostMarks: Record<string, string> = {
  'agent-creator': agentCreator,
  'agent-optimizer': agentOptimizer,
  'skill-creator': skillCreator,
  'skill-optimizer': skillOptimizer,
  'bench-skillsbench': chartMark
};

function GuideMark({ entry, pkg }: { entry: PluginGuide; pkg?: PluginPackage | undefined }) {
  return pkg?.icon ? (
    <PluginMark pkg={pkg} />
  ) : (
    <img alt="" src={hostMarks[entry.key] ?? pluginMark} />
  );
}

function memberIcon(group: MemberGroup) {
  return group.items[0]?.child ? pluginMark : group.label === 'MCP' ? mcpMark : skillMark;
}

type GuideMember = GuideItem & { child?: PluginGuide; href?: string };

interface MemberGroup {
  label: string;
  origin: string;
  items: (GuideItem & { child?: PluginGuide; href?: string })[];
}

type Panel =
  | { kind: 'functions' }
  | { kind: 'usage' }
  | { kind: 'examples' }
  | { kind: 'scope' }
  | { kind: 'item'; item: GuideItem & { href?: string }; group?: MemberGroup }
  | { kind: 'group'; group: MemberGroup };

export function HostGuideLink({ entryId }: { entryId: string }) {
  const { data } = useGuides();
  const key = entryId.replace(/^keeco-/, '');
  const item = data?.find(
    (guide) => guide.key === key && (guide.section === 'children' || guide.section === 'platform')
  );
  return item ? (
    <Link className="plugin-guide-link" to={guideHref(item.section, item.key)}>
      <BookOpen size={16} aria-hidden />
      {copy('运行说明')}
    </Link>
  ) : null;
}

function GuideDocument({
  entry,
  guides,
  pkg,
  state,
  back
}: {
  entry: PluginGuide;
  guides: PluginGuide[];
  pkg: PluginPackage | undefined;
  state: string | undefined;
  back: () => void;
}) {
  const [usageOpen, setUsageOpen] = useState(false);
  const go = useNavigate();
  const parent = guides.find((item) => item.key === entry.parent);
  const managed = entry.section === 'platform' || entry.section === 'children';
  const hosted = managed || entry.section === 'host';
  const usage = managed ? copy('查看说明') : copy('查看用法');
  return (
    <div className="plugin-record plugin-guide-record" data-overview>
      <PluginDetailLayout
        catalogOverview
        name={entry.name}
        description={entry.summary}
        aboutDescription={entry.about}
        icon={<GuideMark entry={entry} pkg={pkg} />}
        backLabel={copy('插件与服务')}
        backInlineLabel={copy('插件与服务')}
        onBack={back}
        actions={
          <>
            {state ? (
              <PluginCatalogStatus state={state} />
            ) : (
              <span className="plugin-guide-badge">
                {managed ? copy('只读') : hosted ? copy('按需启用') : copy('使用说明')}
              </span>
            )}
            {pkg && (
              <Button
                presentation="secondary-surface"
                onClick={() => go(catalog + '?' + new URLSearchParams({ plugin: pkg.packageKey }))}
              >
                {copy('查看插件')}
              </Button>
            )}
          </>
        }
        primaryAction={
          <Button
            presentation="catalog-primary"
            type="primary"
            className="plugin-guide-usage"
            aria-haspopup="dialog"
            onClick={() => setUsageOpen(true)}
          >
            {usage}
          </Button>
        }
        factsHeading={copy('关于')}
        facts={[
          { label: copy('分类'), value: entry.category },
          { label: copy('适用平台'), value: entry.platform },
          parent
            ? {
                label: copy('所属插件'),
                value: <Link to={guideHref(parent.section, parent.key)}>{parent.name}</Link>
              }
            : { label: hosted ? copy('来源') : copy('发布者'), value: entry.publisher },
          {
            label: copy('版本'),
            value: pkg?.originalVersion ?? (hosted ? copy('随宿主更新') : copy('以安装版本为准'))
          }
        ]}
      >
        <GuideContent
          entry={entry}
          guides={guides}
          declaredCount={pkg?.publicActions?.length}
          usageOpen={usageOpen}
          onCloseUsage={() => setUsageOpen(false)}
        />
      </PluginDetailLayout>
    </div>
  );
}

function FeatureCards({
  features,
  icons,
  count,
  openAll,
  openItem,
  action
}: {
  features: readonly GuideItem[];
  icons: LucideIcon[];
  count: string;
  openAll?: () => void;
  openItem: (item: GuideItem) => void;
  action?: (item: GuideItem, index: number) => { open: () => void } | undefined;
}) {
  return (
    <section className="plugin-feature-overview" aria-label={copy('功能')}>
      <header>
        <h2>{copy('功能')}</h2>
        <span>{count}</span>
        {openAll && (
          <Button
            presentation="inline-link"
            type="link"
            className="plugin-all-features"
            aria-haspopup="dialog"
            icon={<ChevronRight size={15} />}
            iconPlacement="end"
            onClick={openAll}
          >
            {copy('全部功能')}
          </Button>
        )}
      </header>
      <ul>
        {features.map((item, i) => {
          const Icon = icons[i] ?? Layers;
          const target = action?.(item, i);
          const content = (
            <>
              <strong>
                <Icon size={19} aria-hidden />
                {item.title}
                {target && <ChevronRight size={15} aria-hidden />}
              </strong>
              <span>{item.description}</span>
            </>
          );
          return (
            <li key={item.title}>
              <ListItemButton
                variant="card"
                className="plugin-feature-card"
                aria-haspopup="dialog"
                onClick={() => action?.(item, i)?.open() ?? openItem(item)}
              >
                <strong>
                  <Icon size={19} aria-hidden />
                  {item.title}
                  <ChevronRight size={15} aria-hidden />
                </strong>
                <span>{item.description}</span>
              </ListItemButton>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
function GuideOperations({
  functions,
  icons
}: {
  functions: readonly GuideItem[];
  icons: LucideIcon[];
}) {
  return (
    <div className="plugin-guide-list plugin-guide-operations">
      {functions.map((item, i) => {
        const Icon = icons[i % icons.length] ?? Layers;
        return (
          <div className="plugin-guide-operation" key={item.title + i}>
            <Icon size={24} aria-hidden />
            <div>
              <strong>{item.title}</strong>
              <p>{item.description}</p>
              {item.operations && <p>{item.operations}</p>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
function GuideModal({
  open,
  expanded,
  title,
  onCancel,
  footer,
  children
}: {
  open: boolean;
  expanded?: boolean;
  title: React.ReactNode;
  onCancel: () => void;
  footer: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Modal
      open={open}
      className="plugin-info-modal"
      classNames={{
        container: 'plugin-guide-surface',
        header: 'plugin-guide-heading',
        close: 'plugin-guide-close',
        footer: 'plugin-guide-footer',
        body: 'plugin-guide-body'
      }}
      overlaySize={expanded ? 'standard' : 'compact'}

      title={title}
      destroyOnHidden
      onCancel={onCancel}
      footer={footer}
    >
      {children}
    </Modal>
  );
}

export function WorkflowFeatures({
  workflow
}: {
  workflow: NonNullable<CatalogOverview['workflow']>;
}) {
  const [open, setOpen] = useState(false);
  const { steps } = workflow;
  const count = copy('{{count}} 个步骤', { count: steps.length });
  const icons = steps.map((step) => step.icon);
  const allLabel = copy('全部步骤');
  return (
    <>
      <FeatureCards
        features={steps.slice(0, 3)}
        count={count}
        icons={icons}
        allLabel={allLabel}
        openAll={steps.length > 3 ? () => setOpen(true) : undefined}
      />
      <GuideModal
        open={open}
        onCancel={() => setOpen(false)}
        footer={null}
        title={
          <span className="plugin-guide-title">
            <LayoutGrid size={24} aria-hidden />
            <span>
              {allLabel}
              <small>{count}</small>
            </span>
          </span>
        }
      >
        <GuideOperations functions={steps} icons={icons} />
      </GuideModal>
    </>
  );
}

export function GuideContent({
  entry,
  guides,
  compact = false,
  live,
  declaredCount,
  usageOpen = false,
  onCloseUsage
}: {
  entry: PluginGuide;
  guides: PluginGuide[];
  compact?: boolean;
  live?: {
    access?: React.ReactNode;
    permissions?: React.ReactNode;
    examples?: React.ReactNode;
    skills?: (GuideItem & { href?: string })[];
    links?: CatalogOverview['featureLinks'];
    operations?: React.ReactNode;
  };
  declaredCount?: number | undefined;
  usageOpen?: boolean;
  onCloseUsage?: () => void;
}) {
  const [selected, show] = useState<Panel>();
  const panel: Panel | undefined = usageOpen ? { kind: 'usage' } : selected;
  const go = useNavigate();
  const location = useLocation();
  const children = guides.filter((item) => item.parent === entry.key);
  const platform = entry.section === 'platform';
  const managed = platform || entry.section === 'children';
  const hosted = managed || entry.section === 'host';
  const memberOrigin = hosted ? copy('宿主提供') : copy('随插件提供');
  const groups: MemberGroup[] = [];
  if (children.length)
    groups.push({
      label: platform ? copy('平台服务') : copy('插件'),
      origin: platform ? copy('宿主管理') : copy('随主插件提供'),
      items: children.map((child) => ({ title: child.name, description: child.summary, child }))
    });
  const skills = live?.skills ?? entry.skills;
  if (skills) groups.push({ label: copy('技能'), origin: memberOrigin, items: skills });
  if (entry.mcp) groups.push({ label: 'MCP', origin: memberOrigin, items: entry.mcp });
  const functions = entry.functions ?? [];
  const hasMore =
    live?.operations ||
    functions.some((item) => !entry.features.some((feature) => feature.title === item.title));
  const icons = guideIcons(entry);
  const AccessIcon = managed ? Layers : entry.section === 'device' ? Smartphone : ShieldCheck;
  const count =
    live && declaredCount
      ? copy('{{count}} 项操作', { count: declaredCount })
      : entry.count
        ? copy(
            declaredCount !== undefined && declaredCount !== entry.count
              ? '说明中列出 {{count}} 项操作'
              : '{{count}} 项操作',
            { count: entry.count }
          )
        : undefined;
  const all = copy('全部功能');
  const openItem = (item: GuideMember, group?: MemberGroup) => {
    show(group ? { kind: 'item', item, group } : { kind: 'item', item });
  };
  const openMember = (item: MemberGroup['items'][number], group: MemberGroup) => {
    if (item.child) go(guideHref(item.child.section, item.child.key));
    else if (item.href && group.label !== copy('技能')) go(item.href);
    else openItem(item, group.items.length === 1 ? group : undefined);
  };
  const title =
    panel?.kind === 'item'
      ? panel.item.title
      : panel?.kind === 'group'
        ? copy('全部{{kind}}', { kind: panel.group.label })
        : panel?.kind === 'usage'
          ? copy('{{name}} · 用法', { name: entry.name })
          : panel?.kind === 'examples'
            ? copy('更多使用示例')
            : all;
  const HeadingIcon =
    panel?.kind === 'examples'
      ? MessageSquare
      : panel?.kind === 'usage'
        ? BookOpen
        : panel?.kind === 'item' && skills?.includes(panel.item)
          ? Sparkles
          : panel?.kind === 'examples'
            ? MessageSquare
            : LayoutGrid;
  const close = () => {
    show(undefined);
    onCloseUsage?.();
  };
  const member = panel?.kind === 'group' || panel?.kind === 'item' ? panel.group : undefined;
  const memberRow = (item: MemberGroup['items'][number], group: MemberGroup) => {
    return (
      <ListItemButton
        variant="card"
        className="plugin-guide-member"
        key={item.href ?? item.title}
        aria-haspopup={item.child ? undefined : 'dialog'}
        onClick={() => openMember(item, group)}
      >
        <img src={memberIcon(group)} alt="" />
        <span>
          <strong>{item.title}</strong>
          <span>
            {panel?.kind === 'group' ? item.description : (item.preview ?? item.description)}
          </span>
        </span>
        {(panel?.kind !== 'group' || item.child) && <ChevronRight size={16} aria-hidden />}
      </ListItemButton>
    );
  };
  return (
    <>
      <FeatureCards
        features={entry.features}
        icons={icons}
        count={count ?? (managed ? copy('运行说明') : copy('主要能力'))}
        openAll={hasMore ? () => show({ kind: 'functions' }) : undefined}
        openItem={(item) => openItem(functions.find((row) => row.title === item.title) ?? item)}
        action={(item, index) => {
          const href = live?.links?.[index];
          if (href) return { open: () => go(href) };
          const detail = functions.find((row) => row.title === item.title);
          if (detail && (detail.operations || detail.description !== item.description))
            return { open: () => openItem(detail) };
        }}
      />
      {!compact && (
        <>
          {live?.access ? (
            <section className="plugin-feature-overview">
              <header>
                <h2>{copy('连接与授权')}</h2>
              </header>
              {live.access}
            </section>
          ) : (
            <section className="plugin-feature-overview">
              <header>
                <h2>{copy('连接与授权')}</h2>
              </header>
              <div className="plugin-guide-access">
                <AccessIcon size={23} aria-hidden />
                <div>
                  <strong>{entry.scope}</strong>
                  <span className="plugin-guide-badge">{copy(entry.access)}</span>
                  <p>{entry.permission}</p>
                </div>
                {live?.permissions ?? (
                  <Button
                    presentation="secondary-surface"
                    aria-haspopup="dialog"
                    onClick={() => show({ kind: 'scope' })}
                  >
                    {copy('查看范围')}
                  </Button>
                )}
              </div>
            </section>
          )}
          {groups.length > 0 && (
            <div className="plugin-guide-groups">
              {groups.map((group) => (
                <section key={group.label} className="plugin-feature-overview">
                  <header>
                    <h2>{group.label}</h2>
                    <span>{group.items.length}</span>
                    {group.items.length > 2 && (
                      <Button
                        presentation="inline-link"
                        className="plugin-all-features"
                        type="link"
                        icon={<ChevronRight size={15} />}
                        iconPlacement="end"
                        aria-haspopup="dialog"
                        onClick={() => show({ kind: 'group', group })}
                      >
                        {copy('更多')}
                      </Button>
                    )}
                  </header>
                  <div className="plugin-guide-members">
                    {group.items.slice(0, 2).map((item) => memberRow(item, group))}
                  </div>
                </section>
              ))}
            </div>
          )}
          <GuideExample
            example={entry.example}
            action={
              live?.examples ? (
                <Button type="link" onClick={() => show({ kind: 'examples' })}>
                  {copy('更多使用示例')}
                </Button>
              ) : undefined
            }
          />
        </>
      )}
      {groups.length > 0 && (
        <div className="plugin-guide-groups">
          {groups.map((group) => (
            <section key={group.label} className="plugin-feature-overview">
              <header>
                <h2>{group.label}</h2>
                <span>{group.items.length}</span>
                {group.items.length > 2 && (
                  <Button
                    className="plugin-all-features"
                    type="link"
                    icon={<ChevronRight size={15} />}
                    iconPlacement="end"
                    aria-haspopup="dialog"
                    onClick={() => show({ kind: 'group', group })}
                  >
                    {copy('更多')}
                  </Button>
                )}
              </header>
              <div className="plugin-guide-members">
                {group.items.slice(0, 2).map((item) => memberRow(item, group))}
              </div>
            </section>
          ))}
        </div>
      )}
      <GuideExample
        example={entry.example}
        action={
          live?.examples && (
            <Button
              type="link"
              className="plugin-all-features"
              aria-haspopup="dialog"
              onClick={() => show({ kind: 'examples' })}
              icon={<ChevronRight size={15} />}
              iconPlacement="end"
            >
              {copy('更多使用示例')}
            </Button>
          )
        }
      />
      <GuideModal
        open={!!panel}
        expanded={!!member}
        title={
          <span className="plugin-guide-title">
            {member ? (
              panel?.kind === 'item' && <img alt="" src={memberIcon(member)} />
            ) : (
              <HeadingIcon size={24} aria-hidden />
            )}
            <span>
              {title}
              {panel?.kind === 'functions' && count && <small>{count}</small>}
              {panel?.kind === 'group' && <small>{panel.group.items.length}</small>}
              {member && (
                <span className="plugin-guide-subtitle">
                  {entry.name} · {panel?.kind === 'item' && member.label + ' · '}
                  {member.origin}
                </span>
              )}
            </span>
          </span>
        }
        onCancel={close}
        footer={
          member ? (
            <Button presentation="catalog-primary" type="primary" onClick={close}>
              {copy('完成')}
            </Button>
          ) : null
        }
      >
        {panel?.kind === 'group' && (
          <div className="plugin-guide-list">
            {panel.group.items.map((item) => memberRow(item, panel.group))}
          </div>
        )}
        {panel?.kind === 'functions' &&
          (live?.operations || <GuideOperations functions={functions} icons={icons} />)}
        {panel?.kind === 'examples' && live?.examples}
        {panel?.kind === 'usage' && (
          <ol className="plugin-guide-steps">
            {entry.steps?.map((step, index) => (
              <li key={index}>
                <span>{index + 1}</span>
                {step}
              </li>
            ))}
          </ol>
        )}
        {panel?.kind === 'item' && (
          <div className={member ? 'plugin-guide-purpose' : undefined}>
            {member && <strong>{copy('用途')}</strong>}
            <p>{panel.item.description}</p>
            {panel.item.operations && <p>{panel.item.operations}</p>}
            {member?.label === copy('技能') && panel.item.href && (
              <Link to={panel.item.href}>{copy('查看技能详情')}</Link>
            )}
          </div>
        )}
      </GuideModal>
    </>
  );
}

export function PluginGuidePage({
  params,
  packages,
  statusOf
}: {
  params: URLSearchParams;
  packages: PluginPackage[];
  statusOf: (pkg: PluginPackage) => string;
}) {
  const { data: guides, error, refetch } = useGuides();
  const { previous, back } = useRouteReturn();
  const go = useNavigate();
  const section = guideSections.find((s) => s.key === params.get('guide'));
  const entry = guides?.find((item) => item.key === params.get('entry'));
  const entries = guides?.filter((item) => item.section === section?.key) ?? [];
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const scroller = root.current?.closest('.capabilities-content');
    if (scroller) scroller.scrollTop = 0;
  }, [entry, section]);
  const returnToList = () => {
    if (previous?.pathname === catalog && back()) return;
    go(entry ? guideHref(entry.section) : section ? guideHref() : catalog, { replace: true });
  };
  if (error) return <LoadFailure title={copy('无法读取使用说明')} onRetry={refetch} />;
  if (!guides) return <CapabilityListSkeleton label={copy('正在读取目录')} />;
  const pkg =
    entry && !entry.parent ? packages.find((p) => catalogKey(p) === entry.key) : undefined;
  if (entry)
    return (
      <GuideDocument
        key={entry.key}
        entry={entry}
        guides={guides}
        pkg={pkg}
        state={pkg ? statusOf(pkg) : undefined}
        back={returnToList}
      />
    );
  return (
    <div className="plugin-guide-index" ref={root}>
      <header>
        <IconButton
          presentation="muted"
          label={copy('返回')}
          icon={<ArrowLeft size={23} />}
          onClick={returnToList}
        />
        <h1>{section ? copy(section.label) : copy('插件与服务')}</h1>
        <Button presentation="secondary-surface" onClick={() => go(catalog)}>
          {copy('插件目录')}
        </Button>
      </header>
      <nav aria-label={copy('插件分类')}>
        {[{ key: 'all', label: '全部' }, ...guideSections].map((s) => (
          <Link
            key={s.key}
            to={guideHref(s.key)}
            aria-current={(section?.key ?? 'all') === s.key ? 'page' : undefined}
          >
            {copy(s.label)}
          </Link>
        ))}
      </nav>
      <div className="plugin-guide-intro">
        <p>
          {section?.description ??
            copy('按用途浏览插件与服务。可用插件取决于设备、安装状态和账号权限。')}
        </p>
        <h2>{section ? copy('{{count}} 项', { count: entries.length }) : copy('按用途浏览')}</h2>
      </div>
      <div className="plugin-guide-grid" data-entries={!!section || undefined}>
        {section
          ? entries.map((item) => (
              <Link to={guideHref(section.key, item.key)} key={item.key}>
                <GuideMark entry={item} pkg={packages.find((p) => catalogKey(p) === item.key)} />
                <strong>{item.name}</strong>
                <ChevronRight size={16} aria-hidden />
              </Link>
            ))
          : guideSections.map((s) => {
              const Icon = sectionIcons[s.key] ?? Puzzle;
              return (
                <Link key={s.key} to={guideHref(s.key)}>
                  <span className="plugin-guide-symbol" data-kind={s.key}>
                    <Icon size={24} aria-hidden />
                  </span>
                  <div>
                    <strong>{copy(s.label)}</strong>
                    <span>
                      {copy('{{count}} 项', {
                        count: guides.filter((item) => item.section === s.key).length
                      })}
                    </span>
                  </div>
                  <ChevronRight size={18} aria-hidden />
                  <p>{s.description}</p>
                </Link>
              );
            })}
      </div>
    </div>
  );
}
