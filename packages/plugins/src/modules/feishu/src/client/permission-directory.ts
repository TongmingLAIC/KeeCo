import {
  operationScopes,
  type FeishuMcpCatalogItem,
  type FeishuPermissionReport
} from '@keeco/contracts';
import type { CatalogDetailContext } from '@keeco/shared/pluginUI/catalogDetail';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { feishuAccountPermissionGroups } from './account-permissions';
import { feishuScopeGroups } from './scope-groups';

export type PermissionGroup = ReturnType<typeof feishuAccountPermissionGroups>[number] & {
  catalogTool?: FeishuMcpCatalogItem;
};

export function catalogGroup(tool: FeishuMcpCatalogItem): PermissionGroup {
  return {
    id: tool.id,
    title: tool.title,
    catalogTool: tool,
    entries: [{ id: tool.name, title: tool.title, description: tool.service, scopes: tool.scopes }]
  };
}

export function matchesCatalog(group: PermissionGroup, report: FeishuPermissionReport) {
  const chosen = group.catalogTool;
  if (!chosen) return true;
  const tool = report.mcpCatalog?.find((candidate) => candidate.id === chosen.id);
  return (
    tool?.name === chosen.name &&
    tool.title === chosen.title &&
    tool.service === chosen.service &&
    tool.risk === chosen.risk &&
    JSON.stringify(tool.scopes) === JSON.stringify(chosen.scopes)
  );
}

export function moduleGrant(group: PermissionGroup, granted: readonly string[]) {
  const missing = new Set<string>();
  const grantedIds = new Set<string>();
  for (const entry of group.entries) {
    if (!entry.scopes.length) continue;
    const operation = { requiredScopes: [], requiredScopeAlternatives: entry.scopes };
    if (operationScopes(operation, granted).every((scope) => granted.includes(scope))) {
      grantedIds.add(entry.id);
      continue;
    }
    // A scope already requested by another action in this module can satisfy a compound grant.
    for (const scope of operationScopes(operation, [...granted, ...missing])) {
      if (!granted.includes(scope)) missing.add(scope);
    }
  }
  return { approved: grantedIds.size, grantedIds, missing: [...missing] };
}

const moduleDomains: Record<string, string> = {
  calendar: 'calendar',
  documents: 'doc',
  'document-writing': 'doc',
  wiki: 'wiki',
  drive: 'drive',
  sheets: 'sheets',
  base: 'bitable',
  tasks: 'task',
  minutes: 'minutes',
  whiteboard: 'board',
  'mcp-people': 'contact',
  'mcp-documents': 'doc',
  'mcp-writing': 'doc',
  'mcp-chats': 'im',
  'mcp-schedule': 'calendar',
  'mcp-calendar-writing': 'calendar',
  'mcp-tasks-writing': 'task',
  'mcp-drive-writing': 'drive',
  'mcp-sheets-writing': 'sheets',
  'mcp-base-writing': 'bitable',
  'mcp-message-search': 'im',
  'mcp-messages': 'im',
  'mcp-messages-writing': 'im',
  'mcp-mail': 'mail'
};
export type PermissionOperation = {
  group: PermissionGroup;
  entry: PermissionGroup['entries'][number];
  risk: FeishuMcpCatalogItem['risk'];
  section: string;
};
export type ScopeItem = { id: string; title: string; write: boolean | undefined };
type Domain = {
  id: string;
  title: string;
  operations: PermissionOperation[];
  sections: { title: string; batch: boolean; items: ScopeItem[] }[];
  scopes: ScopeItem[];
};

export function permissionDirectory(
  pkg: CatalogDetailContext['pkg'],
  groups: PermissionGroup[],
  report: FeishuPermissionReport
) {
  const provider = pkg.declaredConnections?.find((item) => item.id === 'feishu');
  const declared = provider && 'scopes' in provider ? provider.scopes : undefined;
  const caps = new Map(pkg.declaredCapabilities?.map((cap) => [cap.id, cap]));
  const domains = new Map<string, Domain>();
  const obtain = (id: string, title: string) => {
    const current = domains.get(id);
    if (current) return current;
    const domain: Domain = { id, title, operations: [], sections: [], scopes: [] };
    domains.set(id, domain);
    return domain;
  };
  for (const area of feishuScopeGroups) obtain(area.service, copy(area.title));
  const available = new Map<string, Domain>();
  for (const group of [...groups, ...(report.mcpCatalog ?? []).map(catalogGroup)]) {
    const tool = group.catalogTool;
    for (const entry of group.entries) {
      if (!entry.scopes.length) continue;
      const id =
        tool?.service ??
        (group.id === 'mcp-tables'
          ? entry.id.includes('bitable')
            ? 'bitable'
            : 'sheets'
          : (moduleDomains[group.id] ?? group.id));
      const domain = obtain(id, tool?.serviceTitle || group.title);
      const risk =
        tool?.risk ??
        (group.id === 'mcp-messages-writing' ||
        entry.id === 'feishu-application-calendar-write.delete-event'
          ? 'high-risk-write'
          : group.id === 'mcp-messages' || caps.get(entry.id)?.effect === 'none'
            ? 'read'
            : 'write');
      domain.operations.push({
        entry,
        group,
        risk,
        section: tool ? copy('工具目录') : group.title.replace(/^MCP /, '').replace(/权限$/, '')
      });
      for (const scope of entry.scopes.flat())
        if (scope !== 'offline_access' && !available.has(scope)) available.set(scope, domain);
    }
  }
  const item = (id: string, title: string): ScopeItem => ({
    id,
    title,
    write: declared?.[id]?.dataClasses.some((c) => c.endsWith('write'))
  });
  for (const area of feishuScopeGroups) {
    const domain = domains.get(area.service)!;
    for (const section of area.groups) {
      const items = section.items.flatMap(([id, title]) =>
        available.delete(id) ? [item(id, copy(title))] : []
      );
      if (items.length)
        domain.sections.push({
          title: copy(section.title),
          batch: section.batch && items.length > 1,
          items
        });
      domain.scopes.push(...items);
    }
  }
  // A new catalog scope can be reviewed individually, never through an existing group consent.
  for (const [id, domain] of available) {
    const extra = item(id, report.scopeTitles?.[id] || id);
    const title = copy('其他权限');
    let section = domain.sections.find((s) => s.title === title);
    if (!section) {
      section = { title, batch: false, items: [] };
      domain.sections.push(section);
    }
    section.items.push(extra);
    domain.scopes.push(extra);
  }
  const priority = { read: 0, write: 1, 'high-risk-write': 2 };
  for (const domain of domains.values())
    domain.operations.sort(
      (a, b) =>
        Number(!!a.group.catalogTool) - Number(!!b.group.catalogTool) ||
        priority[a.risk] - priority[b.risk]
    );
  return [...domains.values()].filter((d) => d.operations.length || d.scopes.length);
}

export function deniedScopes(report: FeishuPermissionReport) {
  const platform = report.platform;
  if (
    platform?.status !== 'verified' ||
    platform.clientId !== report.identities.find((i) => i.id === report.selectedId)?.clientId
  )
    return new Set<string>();
  return new Set(
    platform.scopes
      .filter((s) => s.scopeType === 'user' && s.grantStatus === 2)
      .map((s) => s.scopeName)
  );
}

export function grantFor(entry: PermissionOperation['entry'], granted: readonly string[]) {
  return operationScopes({ requiredScopes: [], requiredScopeAlternatives: entry.scopes }, granted);
}
