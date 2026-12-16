import { modelSocketQuery } from '@keeco/contracts/model-operation-schema';
import {
  adapterAuthentication,
  modelDirectoryProtocols,
  modelProtocolAuthentication,
  modelProtocolHeaders,
  modelProviderQueryProtocols,
  modelRequestUsageProtocols,
  type ModelProviderInterfaceRoute,
  type ModelProviderInterfaces,
  type ModelProviderQueryInterface,
  type ModelProviderQueryProtocol,
  type ModelServiceQuery,
  type ModelProviderWireOperation
} from '@keeco/contracts/model-service-interfaces';
import {
  connectionModelService,
  modelServiceRoutesForEndpoint,
  type RegisteredModelServiceRoute
} from '@keeco/contracts/omniroute/model-service-setup';
import {
  normalizedProviderEndpoint,
  runtimeProviderBase
} from '@keeco/contracts/provider-endpoint';
import {
  lookupProtocol,
  nativeProviderWireOperation,
  videoTaskProtocol
} from '@keeco/model-adapters/providers/catalog';
import type { ProviderView } from './service.js';

function interfaceRoute(
  route: RegisteredModelServiceRoute,
  connectionBase: string
): ModelProviderInterfaceRoute {
  const { id, protocol, operations, modelService } = route;
  const descriptor = lookupProtocol(protocol)!;
  const tasks = videoTaskProtocol(protocol);
  const adapter = route.adapter;
  const wireOperations: ModelProviderWireOperation[] = adapter
    ? []
    : descriptor.operations.map((operation) => nativeProviderWireOperation(descriptor, operation));
  const websocket = descriptor.transport === 'websocket';
  if (adapter && websocket) {
    for (const [operation, target] of [
      ['stream', adapter] as const,
      ...Object.entries(adapter.sockets ?? {})
    ]) {
      const query = modelSocketQuery(target);
      wireOperations.push({
        operation,
        method: 'WebSocket',
        path: target.path,
        ...(Object.keys(query).length && { query }),
        responseEncodings: ['json', 'binary'],
        billable: true
      });
    }
  } else if (adapter && !adapter.video) {
    const submit = {
      method: 'POST',
      requestEncoding: 'json',
      billable: true,
      responseEncodings: adapter.binary
        ? (['binary'] as const)
        : adapter.stream === 'sse'
          ? (['json', 'sse'] as const)
          : (['json'] as const)
    } as const;
    for (const operation of Object.keys(operations))
      wireOperations.push({
        ...submit,
        operation,
        requestEncoding:
          route.operationSchemas?.[operation]?.requestEncoding ?? adapter.requestEncoding ?? 'json',
        path: route.operationSchemas?.[operation]?.path ?? adapter.path
      });
    if (adapter.poll)
      wireOperations.push({
        method: adapter.poll.method ?? 'POST',
        ...(adapter.poll.method
          ? adapter.poll.query
            ? { query: { [adapter.poll.query]: '{taskId}' } }
            : {}
          : { requestEncoding: 'json' }),
        responseEncodings: ['json'],
        operation: 'poll',
        path: adapter.poll.path + (adapter.poll.method && !adapter.poll.query ? '/{taskId}' : ''),
        billable: false
      });
  }
  if (adapter?.poll?.filePath)
    wireOperations.push({
      operation: 'file',
      method: 'GET',
      path: adapter.poll.filePath,
      query: { file_id: '{fileId}' },
      responseEncodings: ['json'],
      billable: false
    });
  const video = adapter?.video;
  if (tasks || video) {
    const status =
      (video?.statusPath ?? tasks!.status) +
      (video?.statusQuery || video?.statusMethod ? '' : '/{taskId}');
    const submit = {
      method: 'POST',
      requestEncoding: 'json',
      responseEncodings: ['json'],
      billable: true
    } as const;
    wireOperations.push({ operation: 'create', path: adapter?.path ?? tasks!.create, ...submit });
    if (tasks && 'image' in tasks)
      wireOperations.push({ operation: 'create-from-image', path: tasks.image, ...submit });
    wireOperations.push({
      operation: 'status',
      method: video?.statusMethod ?? 'GET',
      ...(video?.statusQuery && { query: { [video.statusQuery]: '{taskId}' } }),
      ...(video?.statusField && { requestEncoding: 'json', requestIdField: video.statusField }),
      path: status,
      responseEncodings: ['json'],
      billable: false
    });
    if (video?.filePath)
      wireOperations.push({
        operation: 'file',
        method: 'GET',
        path: video.filePath,
        query: { file_id: '{fileId}' },
        responseEncodings: ['json'],
        billable: false
      });
    if (video?.contentPath || (tasks && 'content' in tasks))
      wireOperations.push({
        operation: 'content',
        method: 'GET',
        ...(video?.contentSuffix && { query: { index: '0' } }),
        path: video?.contentPath
          ? `${video.contentPath}/{taskId}${video.contentSuffix ? '/content' : ''}`
          : `${status}/content`,
        responseEncodings: ['binary'],
        billable: false
      });
    if (video?.cancelPath || (tasks && 'cancel' in tasks))
      wireOperations.push({
        operation: 'cancel',
        method: 'DELETE',
        path: video?.cancelPath ? `${video.cancelPath}/{taskId}` : status,
        responseEncodings: video ? ['json'] : [],
        billable: false
      });
  }
  const discovery = modelService.discovery;
  const directory =
    discovery.mode === 'list' ? modelDirectoryProtocols[discovery.protocol] : undefined;
  return {
    id,
    protocol,
    role: descriptor.role,
    contracts: operations,
    ...(route.operationSchemas && { operationSchemas: route.operationSchemas }),
    ...(adapter && { adapterProtocol: adapter.protocol }),
    baseUrl: websocket
      ? connectionBase.replace(/^https:/, 'wss:')
      : adapter
        ? connectionBase
        : runtimeProviderBase(protocol, connectionBase),
    authentication: adapter?.queryCredential
      ? { scheme: 'query', parameter: adapter.queryCredential }
      : adapter
        ? adapterAuthentication(adapter.authentication)
        : modelProtocolAuthentication(protocol, route.wire?.authentication),
    headers: adapter
      ? { ...adapter.headers }
      : tasks && 'headers' in tasks
        ? tasks.headers
        : modelProtocolHeaders(protocol),
    execution: websocket ? 'websocket' : tasks || video || adapter?.poll ? 'task' : 'request',
    wireOperations,
    discovery:
      discovery.mode === 'list' && directory
        ? {
            ...discovery,
            baseUrl: adapter?.directoryPath
              ? connectionBase
              : runtimeProviderBase(
                  directory.protocol,
                  discovery.endpoint === modelService.endpoint ? connectionBase : discovery.baseUrl
                ),
            path: adapter?.directoryPath ?? directory.path,
            method: directory.method,
            pagination: directory.pagination,
            authentication: adapter?.directoryPath
              ? adapterAuthentication(adapter.authentication)
              : modelProtocolAuthentication(directory.protocol, route.wire?.authentication),
            headers: adapter?.directoryPath ? {} : modelProtocolHeaders(directory.protocol)
          }
        : { mode: 'manual' }
  };
}

export function canReconcileRequestUsage(
  provider: Pick<ProviderView, 'ownerUserId' | 'baseUrl' | 'status'>,
  registration: ReturnType<typeof connectionModelService>
) {
  const requestUsage = registration?.service.requestUsage;
  return (
    !!requestUsage &&
    provider.ownerUserId === null &&
    provider.status === 'active' &&
    new URL(requestUsage.baseUrl).origin === new URL(provider.baseUrl).origin &&
    registration.endpoint.credentials.some(
      (credential) =>
        credential.id === requestUsage.credential.id &&
        credential.purpose === 'inference' &&
        credential.kind === modelRequestUsageProtocols[requestUsage.protocol].credentialKind
    )
  );
}

export function describeProviderInterfaces(
  provider: ProviderView,
  tenantId: string,
  canQueryProvider: boolean,
  canAdminister: boolean
): ModelProviderInterfaces {
  const binding = provider.modelService;
  const registration = connectionModelService({ ...provider, tenantId });
  if (!registration)
    return {
      providerId: provider.id,
      identity: binding
        ? {
            match: binding.state === 'unavailable' ? 'unavailable' : 'changed',
            recorded: { id: binding.id, endpoint: binding.endpoint, version: binding.version }
          }
        : { match: 'custom' },
      routes: [],
      modelQueries: [],
      usageQueries: []
    };
  const { service, endpoint, match } = registration;
  const base = normalizedProviderEndpoint(provider.baseUrl)!;
  const describeQuery = <Protocol extends ModelProviderQueryProtocol>(
    query: ModelServiceQuery<Protocol>
  ): ModelProviderQueryInterface<Protocol> => {
    const contract = modelProviderQueryProtocols[query.protocol];
    let availability: ModelProviderQueryInterface<Protocol>['availability'] = 'configured';
    if (!canQueryProvider || (contract.credentialPurpose === 'administration' && !canAdminister))
      availability = 'host-unavailable';
    else if (provider.status !== 'active' || binding?.state !== 'registered')
      availability = 'connection-required';
    else if (contract.credentialPurpose === 'administration')
      availability =
        query.endpoint !== endpoint.id && query.baseUrl === contract.administrationBaseUrl
          ? 'credential-required'
          : 'host-unavailable';
    else if (query.endpoint !== endpoint.id || provider.credentialStatus !== 'ok')
      availability = 'connection-required';
    return { ...query, interface: contract, availability };
  };
  return {
    providerId: provider.id,
    identity: {
      match,
      id: service.id,
      version: service.version,
      endpoint: endpoint.id,
      credentials: endpoint.credentials
    },
    routes: modelServiceRoutesForEndpoint(service.id, endpoint.id, tenantId).map((route) =>
      interfaceRoute(route, base)
    ),
    modelQueries: service.modelQueries.map(describeQuery),
    usageQueries: service.usageQueries.map(describeQuery),
    ...(service.requestUsage && {
      requestUsage: {
        ...service.requestUsage,
        interface: modelRequestUsageProtocols[service.requestUsage.protocol],
        availability: !canQueryProvider
          ? 'host-unavailable'
          : binding?.state === 'registered' &&
              provider.credentialStatus === 'ok' &&
              canReconcileRequestUsage(provider, registration)
            ? 'automatic'
            : 'connection-required'
      }
    })
  };
}
