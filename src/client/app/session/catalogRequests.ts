import {
  catalogAssetKind,
  isCatalogKindQuery,
  catalogSearchTool,
  catalogSearchTools,
  type SessionItemView
} from '@keeco/contracts';
import { decodeCallValue, record } from '@keeco/shared/pluginUI/callValues';

const requestKind = catalogAssetKind.extract(['plugin', 'skill', 'mcp', 'agent']);
export type RequestTarget = { kind: (typeof requestKind.options)[number]; id: string };
export type SetupLink = RequestTarget & {
  name: string;
  action: 'install' | 'enable' | 'configure' | 'authorize';
  url: string;
};

export function catalogSetupLocation(url: string) {
  if (!/^\/market\/(plugins|skills|mcp|agents)(?:\?|$)/.test(url) || /[\s\\#]/.test(url)) return;
  const location = new URL(url, 'https://keeco.invalid');
  if (
    [...location.searchParams.keys()].every((key) =>
      ['plugin', 'member', 'panel', 'installation', 'external'].includes(key)
    )
  )
    return location;
}

function setupLink(row: Record<string, unknown>, target: RequestTarget): SetupLink | undefined {
  const { name, status, url, setup } = row;
  if (typeof name !== 'string' || !name.trim() || typeof url !== 'string') return;
  const routes = { plugin: 'plugins', skill: 'skills', mcp: 'mcp', agent: 'agents' };
  const location = catalogSetupLocation(url);
  if (
    !location ||
    (location.pathname !== '/market/' + routes[target.kind] &&
      !(target.kind === 'skill' && location.pathname === '/market/plugins'))
  )
    return;
  if (
    (status === 'not-installed' && setup === 'install') ||
    (status === 'disabled' && setup === 'enable') ||
    (status === 'setup-required' && setup === 'configure') ||
    (status === 'unauthorized' && !row.admissionReason && setup === 'authorize')
  )
    return { ...target, name, action: setup, url: location.pathname + location.search };
}

export function reviewRequestsUrl(tenantId: string, requestId?: string) {
  const url = '/console/resource-grants?tid=' + encodeURIComponent(tenantId) + '&requests=pending';
  return requestId ? url + '&requestId=' + encodeURIComponent(requestId) : url;
}

export function catalogRequests(
  items: readonly SessionItemView[],
  sessionId: string,
  viewerId: string,
  tenantId: string
) {
  const input = items.findLast((item) => item.kind === 'user_message' && !item.parentItemId);
  const execution = input?.requestedExecution;
  const seq = record(input?.payload)?.inputSeq;
  if (
    !input ||
    input.sessionId !== sessionId ||
    !execution ||
    execution.actorId !== viewerId ||
    !Number.isSafeInteger(seq) ||
    record(input.payload)?.historical
  )
    return;
  const targets = new Map<string, RequestTarget>();
  const setup = new Map<string, SetupLink>();
  let review = false;
  for (const item of items) {
    if (item.sessionId !== sessionId || item.parentItemId || item.kind !== 'call') continue;
    const call = record(item.payload);
    if (
      typeof call?.tool !== 'string' ||
      !catalogSearchTools.includes(call.tool) ||
      call.status !== 'succeeded' ||
      call.lastEventType !== 'call.updated' ||
      call.runId !== execution.runId ||
      (call.answeringInputSeq ?? call.sourceInputSeq) !== seq ||
      call.externalTurn ||
      call.externalActivity ||
      call.historical ||
      call.background ||
      typeof call.callId !== 'string' ||
      (item.itemId !== `native-call:${execution.runId}:${call.callId}` &&
        item.itemId !== 'call:' + call.callId)
    )
      continue;
    const receipt = record(decodeCallValue(call.receipt ?? call.detail));
    const params = record(decodeCallValue(receipt?.parameters));
    if ((call.kind ?? receipt?.kind) !== 'tool' || params?.source === 'market') continue;
    const output = record(decodeCallValue(receipt?.output));
    if (!output || output.isError === true) continue;
    const result = output.isError === false ? record(output.value) : output;
    if (
      Array.isArray(result?.unavailableSources) &&
      result.unavailableSources.includes('catalog')
    ) {
      for (const [key, target] of setup)
        if (call.tool === catalogSearchTool(target.kind)) setup.delete(key);
      for (const [key, target] of targets)
        if (call.tool === catalogSearchTool(target.kind)) targets.delete(key);
      if (params?.reviewRequests === true) review = false;
      continue;
    }
    if (params?.reviewRequests === true) {
      review = result?.reviewUrl === reviewRequestsUrl(tenantId);
      continue;
    }
    if (!Array.isArray(result?.items)) continue;
    // Broad inventory and approximate matches are not requests for a specific resource.
    const focused =
      typeof params?.query === 'string' && !result.match && !isCatalogKindQuery(params.query)
        ? params.query.trim()
        : '';
    for (const value of result.items) {
      const row = record(value);
      if (!row || typeof row.id !== 'string' || !row.id || row.id.length > 512) continue;
      const kind = requestKind.safeParse(row.kind);
      if (!kind.success || call.tool !== catalogSearchTool(kind.data)) continue;
      const key = kind.data + ':' + row.id;
      const target = { kind: kind.data, id: row.id };
      const link = setupLink(row, target);
      if (!link) setup.delete(key);
      else if (
        focused &&
        (result.items.length === 1 || link.name === focused || link.id === focused)
      )
        setup.set(key, link);
      if (row.status !== 'unauthorized' || row.admissionReason !== 'enterprise_grant_required')
        targets.delete(key);
      else if (focused) targets.set(key, target);
    }
  }
  if (!review && !targets.size && !setup.size) return;
  return {
    runId: execution.runId,
    review,
    targets: [...targets.values()].slice(-50),
    setup: [...setup.values()]
  };
}
