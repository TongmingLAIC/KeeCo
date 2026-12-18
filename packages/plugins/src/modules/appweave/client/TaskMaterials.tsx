import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  fields,
  label,
  objects,
  type SessionReceipt,
  type Fields
} from '@keeco/components/advanced/market/PluginSessionWorkspace';

function name(value: unknown) {
  const object = fields(value);
  const title = label(object.name ?? object.id ?? value);
  return title
    .trim()
    .slice(0, 128)
    .replace(/[\r\n]/gu, ' ');
}

export function taskMaterials(records: SessionReceipt[]) {
  const files = new Map<string, Fields>();
  for (const { operation, output } of records) {
    if (
      operation !== 'appweave.task.read' ||
      output.sourceTrust !== 'external' ||
      output.nextOffset != null
    )
      continue;
    const path = label(output.path);
    if (files.has(path) || !/(?:^|\/)(?:context_model|concepts|result)\.json$/u.test(path))
      continue;
    try {
      files.set(path, fields(JSON.parse(label(output.content))));
    } catch {
      // The task reader may return only the last fragment of a larger document.
    }
  }
  const entities = new Set<string>();
  const operations = new Set<string>();
  const links = [];
  for (const [path, file] of files) {
    if (/\/result\.json$/u.test(path)) {
      if (!/\/(?:entity-to-table|table-to-entity|reconcile)\//u.test(path)) continue;
      for (const item of objects(file.mappings)) {
        const entity = name(item.entity ?? item.entityId);
        const table = name(item.table ?? item.tableId);
        if (!entity || !table) continue;
        const field = name(item.field);
        const target = field ? table + '.' + field : table;
        links.push({
          entity,
          target,
          verified: item.status === 'verified',
          value: entity + ' → ' + target
        });
      }
    } else {
      for (const [key, values] of [
        ['entities', entities],
        ['operations', operations]
      ] as const) {
        const rows = file[key];
        if (Array.isArray(rows)) for (const row of rows) if (name(row)) values.add(name(row));
      }
    }
  }
  return { entities: [...entities], operations: [...operations], links };
}

export function TaskMaterials({
  model,
  view,
  review
}: {
  model: ReturnType<typeof taskMaterials>;
  view: string;
  review: (target: string) => void;
}) {
  if (view === 'concepts') {
    const concepts = [
      ...model.entities.map((name) => ({ name, kind: '实体' })),
      ...model.operations.map((name) => ({ name, kind: '业务操作' }))
    ];
    if (!concepts.length) return <p>{copy('当前会话暂无概念记录。')}</p>;
    return (
      <table className="plugin-workspace-grid">
        <thead>
          <tr>
            {['概念', '类型', '数据表'].map((k) => (
              <th key={k}>{copy(k)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {concepts.map(({ name, kind }) => (
            <tr key={kind + name}>
              <td>{name}</td>
              <td>{copy(kind)}</td>
              <td>
                {(kind === '实体' &&
                  model.links
                    .filter((t) => t.entity === name)
                    .map((t) => t.target)
                    .join(' · ')) ||
                  '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  if (view !== 'mapping') return null;
  if (!model.links.length) return <p>{copy('当前会话暂无映射记录。')}</p>;
  return (
    <>
      <table className="plugin-workspace-grid">
        <thead>
          <tr>
            {['实体', '数据表', '状态', '操作'].map((key) => (
              <th key={key}>{copy(key)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {model.links.map((row, index) => (
            <tr key={index} data-verified={row.verified}>
              <td>{row.entity}</td>
              <td>{row.target}</td>
              <td>
                <span className="plugin-status" data-tone={row.verified ? 'completed' : 'pending'}>
                  {copy(row.verified ? '已验证' : '候选')}
                </span>
              </td>
              <td>
                <Button type="link" onClick={() => review(row.value)}>
                  {copy('复核意见')}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {model.links.some((row) => !row.verified) && (
        <StatusNotice tone="warning">{copy('候选字段仍需结合页面与接口证据复核。')}</StatusNotice>
      )}
    </>
  );
}
