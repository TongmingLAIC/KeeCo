import {
  modelDirectoryProtocols,
  modelProtocolAuthentication,
  modelProtocolHeaders,
  modelProviderQueryProtocols,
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
  const wireOperations: ModelProviderWireOperation[] = descriptor.operations.map((operation) =>
    nativeProviderWireOperation(descriptor, operation)
  );
  if (tasks) {
    const status = `${tasks.status}/{taskId}`;
    const submit = {
      method: 'POST',
      requestEncoding: 'json',
      responseEncodings: ['json'],
      billable: true
    } as const;
    wireOperations.push({ operation: 'create', path: tasks.create, ...submit });
    if ('image' in tasks)
      wireOperations.push({ operation: 'create-from-image', path: tasks.image, ...submit });
    wireOperations.push({
      operation: 'status',
      method: 'GET',
      path: status,
      responseEncodings: ['json'],
      billable: false
    });
    if ('content' in tasks)
      wireOperations.push({
        operation: 'content',
        method: 'GET',
        path: `${status}/content`,
        responseEncodings: ['binary'],
        billable: false
      });
    if ('cancel' in tasks)
      wireOperations.push({
        operation: 'cancel',
        method: 'DELETE',
        path: status,
        responseEncodings: [],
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
    baseUrl: runtimeProviderBase(protocol, connectionBase),
    authentication: modelProtocolAuthentication(protocol),
    headers: tasks && 'headers' in tasks ? tasks.headers : modelProtocolHeaders(protocol),
    execution: tasks ? 'task' : 'request',
    wireOperations,
    discovery:
      discovery.mode === 'list' && directory
        ? {
            ...discovery,
            baseUrl: runtimeProviderBase(
              directory.protocol,
              discovery.endpoint === modelService.endpoint ? connectionBase : discovery.baseUrl
            ),
            path: directory.path,
            method: directory.method,
            pagination: directory.pagination,
            authentication: modelProtocolAuthentication(directory.protocol),
            headers: modelProtocolHeaders(directory.protocol)
          }
        : { mode: 'manual' }
  };
}

export function describeProviderInterfaces(
  provider: ProviderView,
  tenantId: string,
  canQueryProvider: boolean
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
    if (contract.execution === 'declared') availability = 'declared';
    else if (!canQueryProvider) availability = 'host-unavailable';
    else if (
      query.endpoint !== endpoint.id ||
      provider.status !== 'active' ||
      provider.credentialStatus !== 'ok'
    )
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
    routes: modelServiceRoutesForEndpoint(service.id, endpoint.id).map((route) =>
      interfaceRoute(route, base)
    ),
    modelQueries: service.modelQueries.map(describeQuery),
    usageQueries: service.usageQueries.map(describeQuery)
  };
}
