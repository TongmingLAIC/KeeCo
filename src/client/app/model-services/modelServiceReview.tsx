import { modelAdapterPaths } from '@keeco/shared/modelConfiguration';
import { Modal } from '@keeco/components/basic';
import type {
  ModelAdapterDeclaration,
  ModelOperationDescription
} from '@keeco/contracts/model-operation-schema';
import { apiGet } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

type Declaration = {
  id?: string;
  metadata?: { title?: string; name?: string };
  spec?: {
    credentials?: Record<string, { label?: string; purpose?: string }>;
    services?: Record<
      string,
      {
        routes: Record<
          string,
          {
            endpoint: string;
            protocol: string;
            operations: Record<string, string>;
            operationSchemas?: Record<string, ModelOperationDescription>;
            adapter?: ModelAdapterDeclaration;
          }
        >;
      }
    >;
    endpoints?: Record<
      string,
      {
        baseUrl?: string;
        credentialOptions?: string[];
        connection?: { credentialUrl?: string; documentationUrl?: string };
      }
    >;
  };
};

export type ModelServiceComponent = { kind: string; descriptor?: Record<string, unknown> };

function endpointsOf(component: ModelServiceComponent) {
  const declaration = component.descriptor?.['declaration'] as Declaration | undefined;
  const spec = declaration?.spec;
  const routes = Object.values(spec?.services ?? {}).flatMap(({ routes }) => Object.values(routes));
  return Object.entries(spec?.endpoints ?? {}).map(([id, endpoint]) => {
    const url = URL.parse(endpoint.baseUrl ?? '');
    const host = url?.host ?? endpoint.baseUrl ?? '';
    const credentials = (endpoint.credentialOptions ?? []).map((id) => {
      const credential = spec?.credentials?.[id];
      const purpose = credential?.purpose === 'administration' ? copy('管理') : copy('推理');
      return `${credential?.label ?? id}（${purpose}）`;
    });
    const adapters = routes.flatMap((route) =>
      route.endpoint === id && route.adapter
        ? [
            {
              ...route.adapter,
              paths: modelAdapterPaths(route.protocol, route.adapter),
              operations: Object.entries(route.operations).map(([key, version]) => ({
                name: `${key} @ ${version}`,
                path: route.operationSchemas?.[key]?.path
              }))
            }
          ]
        : []
    );
    return { id, host, basePath: url?.pathname.replace(/\/+$/, ''), credentials, adapters };
  });
}

/** Pages the connection form links to, which the reviewer approves together with the endpoints. */
function pagesOf(components: readonly ModelServiceComponent[]) {
  const pages = new Map<string, Set<string>>();
  for (const component of components) {
    const declaration = component.descriptor?.['declaration'] as Declaration | undefined;
    for (const { connection } of Object.values(declaration?.spec?.endpoints ?? {}))
      for (const [href, purpose] of [
        [connection?.credentialUrl, copy('获取 API Key')],
        [connection?.documentationUrl, copy('模型文档')]
      ] as const) {
        const host = href && URL.parse(href)?.host;
        if (host) pages.set(host, (pages.get(host) ?? new Set()).add(purpose));
      }
  }
  return [...pages].map(([host, purposes]) => ({ host, purposes: [...purposes] }));
}

async function connectionCount(ids: readonly string[]) {
  try {
    const { data } = await apiGet<{ data: { connections: Record<string, number> } }>(
      '/api/v1/model-services/connections'
    );
    return ids.reduce((sum, id) => sum + (data.connections[id] ?? 0), 0);
  } catch {
    return undefined;
  }
}

/** Before a Model service stops, say how many of the organization's connections stop with it. */
export async function confirmModelServiceRemoval(components: readonly ModelServiceComponent[]) {
  const ids = components.flatMap(({ kind, descriptor }) => {
    const id = (descriptor?.['declaration'] as Declaration | undefined)?.id;
    return kind === 'model-service' && id ? [id] : [];
  });
  if (!ids.length) return true;
  const count = await connectionCount(ids);
  return new Promise<boolean>((resolve) => {
    Modal.confirm({
      title: copy('停用模型服务'),
      okText: copy('停用'),
      okButtonProps: { danger: true },
      cancelText: copy('取消'),
      content:
        count === undefined
          ? copy('使用此服务的连接将无法使用。')
          : count
            ? copy('组织内 {{count}} 个连接将无法使用。', { count })
            : copy('组织内没有使用此服务的连接。'),
      onOk: () => resolve(true),
      onCancel: () => resolve(false)
    });
  });
}

/** Ask the user to review where a Model service sends credentials before its bytes are approved. */
export function reviewModelServiceEndpoints(components: readonly ModelServiceComponent[]) {
  const services = components.filter(({ kind }) => kind === 'model-service');
  const pages = pagesOf(services);
  const endpoints = services.flatMap(endpointsOf);
  return new Promise<boolean>((resolve) => {
    Modal.confirm({
      title: copy('启用模型服务'),
      okText: copy('确认并启用'),
      cancelText: copy('取消'),
      content: (
        <div>
          <p>{copy('启用后，组织成员为此服务保存的凭据会发送到以下地址：')}</p>
          {endpoints.some(({ adapters }) => adapters.length) && (
            <p>
              {copy(
                '宿主将在隔离环境中运行供应商提供的适配器代码，处理模型请求和响应。请核对以下操作和请求路径。'
              )}
            </p>
          )}
          <ul>
            {endpoints.map(({ id, host, basePath, credentials, adapters }, index) => (
              <li key={`${id}-${index}`}>
                <strong>{host}</strong>
                {adapters.length > 0 && basePath && <code>{basePath}</code>}
                {credentials.length ? ` · ${credentials.join('、')}` : ''}
                {adapters.map(({ protocol, module, paths, directoryPath, poll, operations }, i) => (
                  <div key={i}>
                    <div>
                      {copy('适配器')} <code>{module}</code> · <code>{protocol}</code>
                    </div>
                    {paths.map((path) => (
                      <div key={path}>
                        {copy('请求路径')} <code>{path}</code>
                      </div>
                    ))}
                    {directoryPath && (
                      <div>
                        {copy('模型目录路径')} <code>{directoryPath}</code>
                      </div>
                    )}
                    {poll && (
                      <div>
                        {copy('轮询路径')}{' '}
                        <code>
                          {poll.method ?? 'POST'} {poll.path}
                          {poll.method
                            ? poll.query
                              ? '?' + poll.query + '={taskId}'
                              : '/{taskId}'
                            : ''}
                        </code>
                      </div>
                    )}
                    {operations.map(({ name, path }) => (
                      <div key={name}>
                        {copy('操作')} <code>{name}</code>
                        {path && (
                          <>
                            {' '}
                            · <code>{path}</code>
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                ))}
              </li>
            ))}
          </ul>
          {pages.length > 0 && (
            <>
              <p>{copy('连接向导会引导成员打开以下网站：')}</p>
              <ul>
                {pages.map(({ host, purposes }) => (
                  <li key={host}>
                    <strong>{host}</strong> · {purposes.join('、')}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      ),
      onOk: () => resolve(true),
      onCancel: () => resolve(false)
    });
  });
}
