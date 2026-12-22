import { useState } from 'react';
import { Eye, KeyRound, PencilLine, ShieldCheck } from 'lucide-react';
import { Button, ContentState, UnifiedSearchInput } from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { DeclaredPluginCapabilities } from '../DeclaredPluginCapabilities';
import { PluginMark } from '../PluginLibraryMark';
import { localText, pluginName, type PluginPackage } from '../pluginLibraryPresentation';
import './MobilePluginSheet.css';

type Permission = NonNullable<PluginPackage['declaredPermissions']>[number];
type Operation = Pick<Permission, 'id' | 'title' | 'description' | 'group' | 'hosts'> & {
  effect?: Permission['effect'] | undefined;
};

export function pluginOperations(pkg: PluginPackage, language: string): Operation[] {
  if (pkg.declaredPermissions?.length) return pkg.declaredPermissions;
  const groups = new Map<string, string>();
  for (const group of pkg.capabilityGroups ?? []) {
    const title =
      group.translations?.[language]?.title ??
      group.translations?.[language.split('-')[0]!]?.title ??
      group.title;
    for (const id of group.capabilities) groups.set(id, title);
  }
  const labels = new Map(
    pkg.publicActions?.map((action) => [
      action.id,
      action.translations?.[language] ?? action.translations?.[language.split('-')[0]!]
    ])
  );
  return (pkg.declaredCapabilities ?? [])
    .filter((op) => op.permissions.length)
    .map((op) => ({
      id: op.id,
      title: labels.get(op.id)?.title ?? op.title,
      description: labels.get(op.id)?.description ?? op.description,
      group: groups.get(op.id) ?? '',
      effect: op.effect
    }));
}

function hostLabel(host: NonNullable<Permission['hosts']>[number]) {
  return copy(host === 'desktop' ? '桌面端' : host === 'mobile' ? '移动端' : '网页端');
}

function Permissions({ operations, declared }: { operations: Operation[]; declared: boolean }) {
  const [filter, setFilter] = useState('');
  const query = filter.trim().toLocaleLowerCase();
  const grouped = new Map<string, Operation[]>();
  let count = 0;
  for (const op of operations) {
    if (
      query &&
      ![op.title, op.description, op.group, op.id, ...(op.hosts?.map(hostLabel) ?? [])]
        .join(' ')
        .toLocaleLowerCase()
        .includes(query)
    )
      continue;
    const rows = grouped.get(op.group);
    if (rows) rows.push(op);
    else grouped.set(op.group, [op]);
    count++;
  }
  return (
    <>
      <p className="mobile-permission-note">
        <ShieldCheck size={18} aria-hidden />
        {copy(
          declared
            ? '这里列出插件声明的权限，实际使用时仍需通过授权检查。'
            : '这些操作需要访问相应资源，实际使用时会检查授权。'
        )}
      </p>
      {operations.length >= 5 && (
        <div className="mobile-permission-search">
          <UnifiedSearchInput
            presentation="mobile"
            type="search"
            enterKeyHint="search"
            value={filter}
            placeholder={copy('搜索权限')}
            aria-label={copy('搜索权限')}
            onChange={setFilter}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing)
                event.currentTarget.blur();
            }}
          />
        </div>
      )}
      {query && count > 0 && <p role="status">{copy('找到 {{count}} 项', { count })}</p>}
      {[...grouped].map(([title, rows]) => (
        <section key={title} className="mobile-permission-group">
          {title && <h3>{title}</h3>}
          <ul>
            {rows.map(({ id, title, description, effect, hosts }) => {
              const Icon =
                effect === 'none' ? Eye : effect === 'idempotent' ? PencilLine : KeyRound;
              return (
                <li key={id}>
                  <Icon aria-hidden size={18} />
                  <div>
                    <strong>{title}</strong>
                    {description && description !== title && <p>{description}</p>}
                    {!!hosts?.length && (
                      <small>
                        {copy('适用端')} · {hosts.map(hostLabel).join(' / ')}
                      </small>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {count === 0 && (
        <ContentState
          title={copy('没有匹配的权限。')}
          actions={
            <Button type="link" onClick={() => setFilter('')}>
              {copy('清除筛选')}
            </Button>
          }
        />
      )}
    </>
  );
}

export function PluginVersion({ pkg }: { pkg: PluginPackage }) {
  const language = useInterfaceLanguage();
  const source = localText(pkg.source, language);
  const publisher = localText(pkg.developer, language) || pkg.publisher;
  return (
    <>
      <dl className="mobile-plugin-version">
        {publisher && (
          <div>
            <dt>{copy('开发者')}</dt>
            <dd>{publisher}</dd>
          </div>
        )}
        {source && source !== publisher && (
          <div>
            <dt>{copy('来源')}</dt>
            <dd>{source}</dd>
          </div>
        )}
        {pkg.originalVersion && (
          <div>
            <dt>{copy('版本')}</dt>
            <dd>{pkg.originalVersion}</dd>
          </div>
        )}
      </dl>
      <Disclosure key={pkg.digest}>
        <Disclosure.Summary>{copy('版本摘要')}</Disclosure.Summary>
        <dl className="mobile-plugin-version">
          <div>
            <dt>{copy('插件标识')}</dt>
            <dd>{pkg.packageKey}</dd>
          </div>
          <div>
            <dt>{copy('版本摘要')}</dt>
            <dd>
              <code>{pkg.digest}</code>
            </dd>
          </div>
        </dl>
      </Disclosure>
    </>
  );
}

const titles = { permissions: '所需权限', actions: '功能列表', version: '版本信息' };
export type PluginPanel = keyof typeof titles;
export function MobilePluginSheet({
  pkg,
  operations,
  panel,
  onClose
}: {
  pkg: PluginPackage;
  operations: Operation[];
  panel: PluginPanel | null;
  onClose: () => void;
}) {
  const language = useInterfaceLanguage();
  return (
    <BottomSheet
      className="keeco-sheet-actions keeco-sheet-form mobile-plugin-sheet"
      title={copy(titles[panel ?? 'permissions'])}
      open={!!panel}
      onClose={onClose}
      footer={
        <Button className="mobile-plugin-finish" mobileAction="primary" block onClick={onClose}>
          {copy('完成')}
        </Button>
      }
    >
      <div className="mobile-plugin-sheet-body">
        <div className="mobile-plugin-sheet-source">
          <PluginMark pkg={pkg} />
          <strong>{pluginName(pkg, language)}</strong>
          {panel !== 'version' && pkg.originalVersion && <span>{pkg.originalVersion}</span>}
          {panel === 'permissions' && (
            <span>{copy('{{count}} 项操作', { count: operations.length })}</span>
          )}
        </div>
        {panel === 'permissions' && (
          <Permissions operations={operations} declared={!!pkg.declaredPermissions?.length} />
        )}
        {panel === 'version' && <PluginVersion pkg={pkg} />}
        {panel === 'actions' && <DeclaredPluginCapabilities pkg={pkg} compact mobile />}
      </div>
    </BottomSheet>
  );
}
