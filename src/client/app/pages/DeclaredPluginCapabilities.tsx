import type { CatalogOverview } from '@keeco/shared/pluginUI/catalogDetail';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ArrowLeft,
  ArrowRight,
  Calendar,
  ChevronRight,
  Download,
  FileText,
  GitBranch,
  Inbox,
  KeyRound,
  Layers,
  Link2,
  type LucideIcon,
  Network,
  Search,
  Send,
  ShieldCheck,
  Smartphone,
  Table,
  Workflow
} from 'lucide-react';
import { useState } from 'react';
import { pluginPublicActions } from '@keeco/contracts';
import { Button, ListItemButton, Modal } from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { bundledCatalogDisplay } from '@keeco/shared/pluginUI/catalogDisplay';
import { KeeCoLogo } from '@keeco/components/basic/KeeCoLogo';
import { PluginMark } from './PluginLibraryMark';
import { localText, pluginName, type PluginPackage } from './pluginLibraryPresentation';
import './DeclaredPluginCapabilities.css';

type Action = NonNullable<PluginPackage['publicActions']>[number];

function localized<T>(value: T & { translations?: Record<string, T> }, language: string): T {
  const translation =
    value.translations?.[language] ?? value.translations?.[language.split('-')[0]!];
  return translation ? { ...value, ...translation } : value;
}

function actionLabel(pkg: PluginPackage, action: Action, language: string) {
  const label = localized(action, language);
  // The compiler appends model invocation instructions to the operation description.
  if (pkg.generatedBy !== 'Klein' || action.id !== 'run_workflow') return label;
  const feature = pkg.features?.find((item) => item.key === action.id);
  const summary = localText(feature?.summary, language)?.trim();
  return summary ? { ...label, description: summary } : label;
}

function actionsOf(pkg: PluginPackage) {
  return pkg.publicActions ?? pluginPublicActions(pkg.declaredCapabilities ?? []);
}

function groupedActions(pkg: PluginPackage, language: string, groupIds?: readonly string[]) {
  const declared = (pkg.capabilityGroups ?? []).filter(
    (group) => !groupIds || groupIds.includes(group.id)
  );
  const actions = actionsOf(pkg).filter(
    (action) => !groupIds || declared.some((group) => group.capabilities.includes(action.id))
  );
  const remaining = new Map(actions.map((action) => [action.id, action]));
  const groups = declared.map((group) => {
    const { title, summary } = localized(group, language);
    const members = group.capabilities.flatMap((id) => {
      const action = remaining.get(id);
      remaining.delete(id);
      return action ? [action] : [];
    });
    return { key: group.id, title, summary, members };
  });
  if (remaining.size)
    groups.push({
      key: '',
      title: copy(declared.length ? '其他功能' : '功能列表'),
      summary: '',
      members: [...remaining.values()]
    });
  return {
    actions,
    groups: groups.filter((group) => group.members.length),
    grouped: declared.length > 0
  };
}

const featureIcons = new Map<string, LucideIcon>([
  ['discover', Search],
  ['browse', Search],
  ['account', Link2],
  ['connect', Link2],
  ['submit', Send],
  ['push', Send],
  ['network', Network],
  ['resources', ShieldCheck],
  ['pair', Smartphone],
  ['clone', Download],
  ['sync', GitBranch],
  ['workflow', Workflow],
  ['run_workflow', Workflow],
  ['meetings', Calendar],
  ['caldav', Calendar],
  ['ingest', Inbox],
  ['read', FileText],
  ['table', Table]
]);

export function PluginFeatureOverview({
  pkg,
  highlights
}: {
  pkg: PluginPackage;
  highlights?: CatalogOverview['highlights'];
}) {
  const language = useInterfaceLanguage();
  const [selected, setSelected] = useState<string | null>();
  const { actions, groups } = groupedActions(pkg, language);
  const featured = groups.filter((group) => group.key).slice(0, 3);
  const curated = (highlights ?? []).flatMap((item) => {
    const members = item.operations
      ? actions.filter((action) => item.operations?.includes(action.id))
      : groups.find((group) => group.key === item.key)?.members;
    return members?.length ? [{ ...item, members }] : [];
  });
  const cards = curated.length
    ? curated
    : featured.length
      ? featured
      : actions.slice(0, 3).map((action) => {
          const { title, description } = actionLabel(pkg, action, language);
          return { key: action.id, title, summary: description, members: [action] };
        });
  const current = cards.find((card) => card.key === selected);
  const all = copy('全部功能');
  return (
    <section className="plugin-feature-overview" aria-label={copy('功能')}>
      <header>
        <h2>{copy('功能')}</h2>
        <span>{copy('{{count}} 项操作', { count: actions.length })}</span>
        <Button
          type="link"
          className="plugin-all-features"
          aria-haspopup="dialog"
          icon={<ChevronRight size={15} />}
          iconPlacement="end"
          onClick={() => setSelected(null)}
        >
          {all}
        </Button>
      </header>
      <ul>
        {cards.map(({ key: id, title, summary }) => {
          const Icon =
            curated.find((item) => item.key === id)?.icon ?? featureIcons.get(id) ?? Layers;
          return (
            <li key={id}>
              <ListItemButton
                variant="card"
                className="plugin-feature-card"
                aria-haspopup="dialog"
                onClick={() => setSelected(id)}
              >
                <strong>
                  <Icon size={19} aria-hidden />
                  {title}
                  <ChevronRight size={15} aria-hidden />
                </strong>
                {summary !== title && <span>{summary}</span>}
              </ListItemButton>
            </li>
          );
        })}
      </ul>
      <Modal
        open={selected === null || !!current}
        overlaySize="standard"
        title={current?.title ?? all}
        destroyOnHidden
        footer={null}
        onCancel={() => setSelected(undefined)}
      >
        {current ? (
          <>
            {!!featured.length && current.summary && (
              <p className="plugin-group-description">{current.summary}</p>
            )}
            <ActionList pkg={pkg} actions={current.members} language={language} />
          </>
        ) : (
          selected === null && <DeclaredPluginCapabilities pkg={pkg} />
        )}
      </Modal>
    </section>
  );
}

function ActionList({
  actions,
  language,
  pkg
}: {
  actions: Action[];
  language: string;
  pkg: PluginPackage;
}) {
  const exchange = bundledCatalogDisplay(pkg.hostKey ?? pkg.builtin)?.exchange;
  const showExchange =
    exchange &&
    actions.length === 2 &&
    [exchange.inbound, exchange.outbound].every((id) => actions.some((action) => action.id === id));
  const rows = actions.map((action) => ({ id: action.id, ...actionLabel(pkg, action, language) }));
  const commonRequirement =
    rows.length > 1 && rows.every((row) => row.requirements === rows[0]?.requirements)
      ? rows[0]?.requirements
      : undefined;
  return (
    <>
      <div className={showExchange ? 'plugin-action-exchange' : undefined}>
        {showExchange && (
          <div className="plugin-exchange-ends" aria-hidden>
            <span>
              <KeeCoLogo wordmark />
            </span>
            <span className="plugin-exchange-lines">
              <i />
              <i />
            </span>
            <span>
              <PluginMark pkg={pkg} />
              {pluginName(pkg, language)}
            </span>
          </div>
        )}
        <ul className="plugin-action-list">
          {rows.map(({ id, title, description, requirements }) => (
            <li key={id}>
              <strong>
                {showExchange &&
                  (id === exchange.inbound ? (
                    <ArrowLeft size={16} aria-hidden />
                  ) : (
                    <ArrowRight size={16} aria-hidden />
                  ))}
                {title}
              </strong>
              {description !== title && <p>{description}</p>}
              {requirements && !commonRequirement && (
                <p className="plugin-action-requirement">{requirements}</p>
              )}
            </li>
          ))}
        </ul>
      </div>
      {commonRequirement && (
        <p className="plugin-action-prerequisite">
          <KeyRound size={15} aria-hidden />
          {commonRequirement}
        </p>
      )}
    </>
  );
}

export function DeclaredPluginCapabilities({
  pkg,
  groupIds,
  compact = false,
  mobile = false
}: {
  pkg: PluginPackage;
  groupIds?: readonly string[] | undefined;
  compact?: boolean;
  mobile?: boolean;
}) {
  const language = useInterfaceLanguage();
  const [search, setSearch] = useState('');
  const query = search.trim().toLocaleLowerCase();
  const { actions, groups, grouped } = groupedActions(pkg, language, groupIds);
  const results = groups
    .map((group) => ({
      ...group,
      members:
        !query ||
        (grouped && (group.title + ' ' + group.summary).toLocaleLowerCase().includes(query))
          ? group.members
          : group.members.filter((action) => {
              const label = actionLabel(pkg, action, language);
              return [
                label.title,
                label.description,
                label.requirements,
                action.id,
                ...(action.implementations ?? [])
              ]
                .join(' ')
                .toLocaleLowerCase()
                .includes(query);
            })
    }))
    .filter((group) => group.members.length);
  const count = results.reduce((sum, group) => sum + group.members.length, 0);
  if (!actions.length)
    return (
      <StatusNotice as="p" tone="neutral">
        {copy('此版本尚未声明面向用户的操作。')}
      </StatusNotice>
    );
  const expandable = !query && ((compact && grouped) || actions.length >= 8);
  return (
    <div className="plugin-capability-index">
      {actions.length >= 8 && (
        <div className="plugin-capability-toolbar">
          <span aria-live="polite">{copy('{{count}} 项操作', { count })}</span>
          <UnifiedSearchInput
            className="plugin-capability-search"
            {...(mobile ? { presentation: 'mobile' as const, type: 'search' } : {})}
            value={search}
            onChange={setSearch}
            allowClear
            showSearchButton={false}
            aria-label={copy('搜索功能')}
            placeholder={copy('搜索功能')}
          />
        </div>
      )}
      {expandable ? (
        <div className="plugin-capability-groups">
          {results.map((group) => (
            <Disclosure key={group.key}>
              <Disclosure.Summary>
                <span className="plugin-capability-group-title">
                  <strong>{group.title}</strong>
                  {group.summary && <small>{group.summary}</small>}
                </span>
                <span className="plugin-capability-group-count">
                  {copy('{{count}} 项操作', { count: group.members.length })}
                </span>
              </Disclosure.Summary>
              <div className="plugin-capability-group-body">
                <ActionList pkg={pkg} actions={group.members} language={language} />
              </div>
            </Disclosure>
          ))}
        </div>
      ) : (
        results.map((group) => {
          const list = <ActionList pkg={pkg} actions={group.members} language={language} />;
          if (!grouped) return <div key={group.key}>{list}</div>;
          return (
            <section className="plugin-capability-matches" key={group.key}>
              <h3>{group.title}</h3>
              {group.summary && <p className="plugin-group-description">{group.summary}</p>}
              {list}
            </section>
          );
        })
      )}
      {!count && (
        <StatusNotice as="p" tone="neutral" className="plugin-capability-empty">
          {copy('没有匹配的功能，请尝试其他关键词。')}
        </StatusNotice>
      )}
    </div>
  );
}
