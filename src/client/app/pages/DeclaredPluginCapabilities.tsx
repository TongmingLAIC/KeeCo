import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ArrowLeft, ArrowRight, KeyRound } from 'lucide-react';
import { useState } from 'react';
import { pluginPublicActions } from '@keeco/contracts';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { bundledCatalogDisplay } from '@keeco/plugins/catalog/client';
import { KeeCoLogo } from '@keeco/components/basic/KeeCoLogo';
import { PluginMark } from './PluginLibraryMark';
import { pluginName, type PluginPackage } from './pluginLibraryPresentation';
import './DeclaredPluginCapabilities.css';

type Action = NonNullable<PluginPackage['publicActions']>[number];

function localized<T>(value: T & { translations?: Record<string, T> }, language: string): T {
  const translation =
    value.translations?.[language] ?? value.translations?.[language.split('-')[0]!];
  return translation ? { ...value, ...translation } : value;
}

function actionsOf(pkg: PluginPackage) {
  return pkg.publicActions ?? pluginPublicActions(pkg.declaredCapabilities ?? []);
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
  const rows = actions.map((action) => ({ id: action.id, ...localized(action, language) }));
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
  const results = groups
    .map((group) => ({
      ...group,
      members:
        !query ||
        (declared.length && (group.title + ' ' + group.summary).toLocaleLowerCase().includes(query))
          ? group.members
          : group.members.filter((action) => {
              const label = localized(action, language);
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
  const expandable = !query && ((compact && declared.length > 0) || actions.length >= 8);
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
          if (!declared.length) return <div key={group.key}>{list}</div>;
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
