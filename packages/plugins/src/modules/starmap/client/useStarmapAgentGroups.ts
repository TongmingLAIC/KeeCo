import { useContext } from 'react';
import { queryOptions, useQueries } from '@tanstack/react-query';
import type { PeerAgentGroupsView, StarmapAgentDirectory } from '@keeco/contracts';
import { useAuth } from '@keeco/shared/auth';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import {
  activePeerPair,
  type ConnectionTopology,
  type TopologyAgentGroup
} from './connectionTopology';
import type { useEnterpriseSupplySources } from './EnterpriseSupply';

export const starmapGroupsPath = '/api/v1/starmap/agent-groups';

export type GroupDirectoryState =
  'ready' | 'pending' | 'error' | 'not-shared' | 'unsupported' | 'partial';
type Source = ReturnType<typeof useEnterpriseSupplySources>[number];

function enterpriseGroup(
  group: NonNullable<StarmapAgentDirectory['enterpriseGroups']>[number],
  entityName?: string
): TopologyAgentGroup {
  return {
    id: JSON.stringify([group.source.id, group.id]),
    name: group.source.name === entityName ? group.name : group.source.name + ' · ' + group.name,
    members: group.members
  };
}

function readFailure(reason: unknown): GroupDirectoryState {
  if (reason instanceof ApiError && reason.status === 403) return 'not-shared';
  if (reason instanceof ApiError && (reason.status === 404 || reason.status === 501))
    return 'unsupported';
  return 'error';
}

function combinedState(states: GroupDirectoryState[]): GroupDirectoryState {
  if (!states.length) return 'unsupported';
  if (states.every((state) => state === 'ready')) return 'ready';
  if (states.includes('ready')) return 'partial';
  return (
    states.find((state) => state === 'pending' || state === 'error') ?? states[0] ?? 'unsupported'
  );
}

export function useStarmapAgentGroups(
  base: ConnectionTopology,
  sources: readonly Source[],
  expanded: ReadonlySet<string>,
  searching: boolean,
  loadCurrent = false
) {
  const { user } = useAuth();
  const subject = authSubjectId(user);
  const management = useContext(ManagementScopeContext);
  const queryKey = [
    'starmap-agent-groups',
    user?.kind,
    subject,
    user?.tenantId,
    management?.tenantId ?? null,
    base.current.id
  ];
  const directoryOptions = queryOptions({
    queryKey,
    queryFn: ({ signal }) => apiRequest<StarmapAgentDirectory>(starmapGroupsPath, { signal }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchInterval: 15000
  });
  const ownQueries =
    subject && (loadCurrent || searching || expanded.has(base.current.id))
      ? [directoryOptions]
      : [];
  const [own] = useQueries({ queries: ownQueries });
  const pairs = base.neighbors.flatMap(({ node, edges }) =>
    subject && (expanded.has(node.id) || searching)
      ? edges.flatMap((edge) =>
          edge.kind === 'peer' && activePeerPair(edge.pair)
            ? [{ entityId: node.id, pairingId: edge.pair.id }]
            : []
        )
      : []
  );
  const peers = useQueries({
    queries: pairs.map(({ entityId, pairingId }) => ({
      queryKey: [...queryKey, 'peer', entityId, pairingId],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        apiRequest<PeerAgentGroupsView>('/api/v1/connectors/devices/lan/agent-groups', {
          method: 'POST',
          body: { pairingId },
          signal,
          tolerate401: true
        }),
      gcTime: 0,
      retry: false,
      refetchInterval: 15000
    }))
  });
  const directories = new Map<string, readonly TopologyAgentGroup[] | undefined>();
  const states = new Map<string, GroupDirectoryState>();
  directories.set(
    base.current.id,
    own?.isSuccess
      ? [
          ...own.data.groups,
          ...(own.data.enterpriseGroups ?? []).map((group) => enterpriseGroup(group))
        ]
      : undefined
  );
  states.set(
    base.current.id,
    !subject
      ? 'not-shared'
      : own?.isSuccess
        ? 'ready'
        : own?.isError
          ? readFailure(own.error)
          : 'pending'
  );
  for (const { node, edges } of base.neighbors) {
    if (node.kind !== 'device' && node.kind !== 'service') continue;
    const groups = new Map<string, TopologyAgentGroup>();
    const status: GroupDirectoryState[] = [];
    if (node.role === 'upstream') {
      for (const edge of edges) {
        if (edge.kind !== 'enterprise') continue;
        const source = sources.find((item) => item.connection.id === edge.connection.id);
        if (source?.status !== 'ready') {
          status.push(source?.status === 'pending' ? 'pending' : 'error');
          continue;
        }
        if (!source.catalog.agentGroups) {
          status.push('unsupported');
          continue;
        }
        const access = source.catalog.enterpriseCatalog?.agents;
        const groupAccess = source.catalog.enterpriseCatalog?.agentGroups;
        const denied = new Set([...(access?.denied ?? []), ...(groupAccess?.denied ?? [])]);
        const unavailable = new Set([
          ...(access?.unavailable ?? []),
          ...(groupAccess?.unavailable ?? [])
        ]);
        const enterprises =
          source.connection.enterprises &&
          new Set(source.connection.enterprises.map(({ id }) => id));
        const visible = source.catalog.agentGroups.filter(
          ({ source: owner }) =>
            !denied.has(owner.id) &&
            !unavailable.has(owner.id) &&
            (owner.kind !== 'organization' || !enterprises || enterprises.has(owner.id))
        );
        if (denied.size) status.push('not-shared');
        if (unavailable.size) status.push('error');
        if (visible.length || (!denied.size && !unavailable.size)) status.push('ready');
        for (const group of visible) {
          const entry = enterpriseGroup(group, node.name);
          groups.set(entry.id, entry);
        }
      }
    } else if (node.role === 'peer') {
      pairs.forEach((pair, index) => {
        if (pair.entityId !== node.id) return;
        const query = peers[index]!;
        if (query.isSuccess) {
          status.push(query.data.state);
          if (query.data.state === 'ready')
            for (const group of query.data.groups) groups.set(group.id, group);
        } else status.push(query.isError ? readFailure(query.error) : 'pending');
      });
      if (!status.length) status.push('not-shared');
    } else {
      directories.set(node.id, undefined);
      states.set(node.id, 'unsupported');
      continue;
    }
    const state = combinedState(status);
    directories.set(
      node.id,
      state === 'ready' || state === 'partial' ? [...groups.values()] : undefined
    );
    states.set(node.id, state);
  }
  return { directories, states, own, queryKey };
}
