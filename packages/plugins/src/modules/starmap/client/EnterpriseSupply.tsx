import { useId } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { AccountResourceCatalog, AccountResourceCatalogEntry } from '@keeco/contracts';
import { ContentState, Disclosure, StatusNotice } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  accountResourceCatalogOptions,
  accountResourceDisplay,
  isResourceConnectionAvailable,
  type ResourceConnection
} from '@keeco/shared/api/accountResourceCatalog';

const resourceKinds = {
  models: '模型',
  speechModels: '语音模型',
  agents: '智能体',
  workflows: '工作流',
  skills: '技能',
  plugins: '插件',
  mcp: 'MCP 服务',
  directories: '企业通讯录'
} satisfies Partial<Record<keyof AccountResourceCatalog, string>>;

type ResourceKind = keyof typeof resourceKinds;
const kinds = Object.keys(resourceKinds) as ResourceKind[];

type SupplySource = { connection: ResourceConnection } & (
  | { status: 'ready'; catalog: AccountResourceCatalog }
  | { status: 'pending' | 'error' | 'unavailable' }
);

export function useEnterpriseSupplySources(connections: readonly ResourceConnection[]) {
  const queries = useQueries({
    queries: connections.map((connection) => ({
      ...accountResourceCatalogOptions(connection),
      enabled: isResourceConnectionAvailable(connection)
    }))
  });
  return connections.map((connection, index): SupplySource => {
    const query = queries[index]!;
    if (!isResourceConnectionAvailable(connection)) return { connection, status: 'unavailable' };
    if (query.isSuccess) return { connection, status: 'ready', catalog: query.data };
    return { connection, status: query.status };
  });
}

function collectSupply(sources: readonly SupplySource[]) {
  const suppliers = new Map<
    string,
    { name: string; groups: Map<ResourceKind, Map<string, AccountResourceCatalogEntry>> }
  >();
  const counts = new Map<ResourceKind, number>();
  let restricted = false;
  let partial = false;
  for (const source of sources) {
    if (source.status !== 'ready') continue;
    const { catalog, connection } = source;
    for (const kind of kinds) {
      const access =
        kind === 'models' || kind === 'speechModels'
          ? undefined
          : catalog.enterpriseCatalog?.[kind];
      restricted ||= Boolean(access?.denied?.length);
      partial ||= Boolean(access?.unavailable?.length);
      for (const resource of catalog[kind] ?? []) {
        const { id, name } = resource.source;
        if (access?.denied?.includes(id) || access?.unavailable?.includes(id)) continue;
        const supplierKey = JSON.stringify([
          connection.instanceId ?? null,
          connection.instanceId ? null : connection.id,
          id
        ]);
        let supplier = suppliers.get(supplierKey);
        if (!supplier) {
          supplier = { name, groups: new Map() };
          suppliers.set(supplierKey, supplier);
        }
        let group = supplier.groups.get(kind);
        if (!group) {
          group = new Map();
          supplier.groups.set(kind, group);
        }
        if (group.has(resource.id)) continue;
        group.set(resource.id, resource);
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
    }
  }
  return { suppliers, counts, restricted, partial };
}

export function EnterpriseSupply({
  sources,
  recipient,
  language
}: {
  sources: readonly SupplySource[];
  recipient: string;
  language: string;
}) {
  const disclosureGroup = useId();
  const { suppliers, counts, restricted, partial } = collectSupply(sources);
  const ready = sources.some((source) => source.status === 'ready');
  const pending = sources.some((source) => source.status === 'pending');
  const failed = sources.some((source) => source.status === 'error');
  const unavailable = sources.some((source) => source.status === 'unavailable');
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const groups = [...suppliers].map(([id, supplier]) => (
    <section className="connection-topology-supplier" key={id}>
      <h4>{copy('{{v0}} 向 {{v1}} 提供', { v0: supplier.name, v1: recipient })}</h4>
      <ul className="connection-topology-resource-groups" role="list">
        {[...supplier.groups].map(([kind, entries]) => {
          const label = copy(resourceKinds[kind]);
          return (
            <li key={kind}>
              <Disclosure className="connection-topology-resource-group" name={disclosureGroup}>
                <Disclosure.Summary
                  aria-label={copy('{{v0}} · {{v1}} 项', { v0: label, v1: entries.size })}
                >
                  <span>{label}</span>
                  <span className="connection-topology-resource-count">{entries.size}</span>
                </Disclosure.Summary>
                <ul className="connection-topology-resource-list" role="list">
                  {[...entries.values()].map((resource) => {
                    const display = accountResourceDisplay(resource, language);
                    return (
                      <li key={resource.id}>
                        {display.name}
                        {display.providerName && (
                          <small className="connection-topology-resource-provider">
                            {display.providerName}
                          </small>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Disclosure>
            </li>
          );
        })}
      </ul>
    </section>
  ));
  return (
    <section
      className="connection-topology-card connection-topology-enterprise-supply"
      aria-label={copy('资源供给')}
    >
      <div className="connection-topology-supply-section connection-topology-supply-summary">
        <header className="connection-topology-supply-heading">
          <h3>{copy('资源供给')}</h3>
          {total > 0 && (
            <span className="connection-topology-resource-count">
              {copy('可用 {{v0}} 项', { v0: total })}
            </span>
          )}
        </header>
        {pending &&
          (ready ? (
            <StatusNotice as="span" className="connection-topology-supply-status" tone="loading">
              {copy('正在读取授权资源…')}
            </StatusNotice>
          ) : (
            <ContentState busy title={copy('正在读取授权资源…')} />
          ))}
        {failed && (
          <StatusNotice as="span" className="connection-topology-supply-status" tone="warning">
            {copy('共享授权暂未更新，正在自动重试。')}
          </StatusNotice>
        )}
        {(partial || (unavailable && ready)) && (
          <StatusNotice as="span" className="connection-topology-supply-status" tone="warning">
            {copy('部分企业资源暂不可用')}
          </StatusNotice>
        )}
        {restricted && (
          <StatusNotice as="span" className="connection-topology-supply-status" tone="info">
            {copy('部分企业资源尚未授权')}
          </StatusNotice>
        )}
        {!ready && !pending && !failed && unavailable && (
          <p>{copy('连接恢复后可查看企业资源。')}</p>
        )}
        {!total && !pending && !failed && !unavailable && !partial && !restricted && (
          <p>{copy('暂无授权资源')}</p>
        )}
        {suppliers.size > 1 && counts.size > 1 && (
          <dl className="connection-topology-resource-counts">
            {kinds
              .filter((kind) => counts.has(kind))
              .map((kind) => (
                <div key={kind}>
                  <dt>{copy(resourceKinds[kind])}</dt>
                  <dd>{counts.get(kind)}</dd>
                </div>
              ))}
          </dl>
        )}
      </div>
      {groups}
    </section>
  );
}
