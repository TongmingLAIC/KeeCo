import { createHash } from 'node:crypto';
import type { FeishuMcpCatalogItem } from '@keeco/contracts';
import { ConnectorInvokeError, type ConnectorExec } from '@keeco/connections';
import {
  catalogOperations,
  catalogServices,
  type CatalogOperation
} from '../catalog/operations.generated.js';
import { feishuMcpTools } from './mcp-tools.js';
import { localCatalog } from './local-catalog.js';

// A second name for an existing endpoint must not bypass its narrower argument or consent rules.
const specialized = new Set([
  'calendar.event.create',
  'calendar.freebusy.list',
  'drive.files.copy',
  'drive.files.create_folder',
  'im.chats.search',
  'im.chat.members.get',
  'mail.user_mailbox.folder.list',
  'mail.user_mailbox.message.get',
  'mail.user_mailbox.message.list',
  'task.tasks.create',
  'task.tasks.patch',
  'task.tasklists.create',
  'task.subtasks.create',
  'task.tasks.add_tasklist',
  'task.members.add',
  'task.comments.create',
  'sheets.spreadsheet.create',
  'sheets.spreadsheet.sheet.find',
  'sheets.spreadsheet.sheet.replace'
]);

const remoteMessages = [
  ['get-messages', '读取聊天消息', 'im-v1-message-list'],
  ['get-thread-messages', '读取话题消息', 'im-v1-message-list'],
  ['search-messages', '按条件搜索消息', 'search-v2-message-create'],
  ['search-groups', '搜索可见群组', 'im-v1-chat-search'],
  ['get-group-members', '查询群成员', 'im-v1-chat-members-get'],
  ['get-read-status', '查询消息已读状态', 'im.messages.read_status']
] as const;

export const catalogRoutes = {
  read: 'catalog-read',
  write: 'catalog-write',
  'high-risk-write': 'catalog-sensitive'
} as const;

export type CatalogTool = FeishuMcpCatalogItem & {
  operation?: CatalogOperation;
  remote: boolean;
  write: boolean;
};

function descriptor(tool: Omit<CatalogTool, 'id' | 'write'>): CatalogTool {
  // Bind opt-in to the route, permissions and input contract across catalog upgrades.
  const signature = createHash('sha256').update(JSON.stringify(tool)).digest('hex').slice(0, 32);
  return { ...tool, id: 'mcp-catalog-' + signature, write: tool.risk !== 'read' };
}

function classify({ name, path, method, risk, scopes }: CatalogOperation) {
  if (method === 'DELETE' || risk === 'high-risk-write') return 'high-risk-write';
  // Some read-only searches use POST and are conservatively marked as writes upstream.
  if (
    method === 'POST' &&
    /\.(search|query|batch_get)$/.test(name) &&
    /\/(search|search_launchable|query|batch_get)$/.test(path) &&
    scopes.every((group) => group.every(isReadScope))
  )
    return 'read';
  if (risk === 'read') return 'read';
  if (
    /\.(send|forward|transfer_owner|recall|revert|cancel_scheduled_send|(?:batch_)?(?:trash|delete|remove)(?:_\w+)?|add_members)$/.test(
      name
    ) ||
    /^(?:im\.chat\.(?:join_requests|managers|members|moderation)|calendar\.event\.attendee|mail\.user_mailbox\.rule)\./.test(
      name
    ) ||
    name === 'im.chats.link'
  )
    return 'high-risk-write';
  return risk;
}

const isReadScope = (scope: string) => /:(read|readonly|read_only)$/.test(scope);
export const automaticModule = 'mcp-auto';

function endpoint(op: CatalogOperation) {
  return op.method + ' ' + op.path.replace(/\{\w+\}/g, '{}');
}
const localOperations = Array.from(localCatalog.values(), ({ operation }) => operation);
const localRoutes = new Set(localOperations.map(endpoint));
const originals = new Map(catalogOperations.map((op) => [op.name, endpoint(op)]));
const reserved = new Map(catalogOperations.map((op) => [endpoint(op), op.name]));

export type CatalogSnapshot = {
  byName: ReadonlyMap<string, CatalogTool>;
  items: FeishuMcpCatalogItem[];
  services: Record<string, string>;
};

export function buildCatalog(
  operations: CatalogOperation[],
  services: Record<string, string>,
  base?: CatalogSnapshot
): CatalogSnapshot {
  services = {
    ...services,
    sheets: '电子表格',
    bitable: '多维表格',
    mail: '邮箱',
    im: '即时通讯',
    drive: '云空间',
    board: '画板'
  };
  const tools: CatalogTool[] = [];
  const endpoints = new Set<string>();
  for (const operation of operations) {
    const { name, title, service } = operation;
    const route = endpoint(operation);
    if (localCatalog.has(name) || localRoutes.has(route)) continue;
    if (endpoints.has(route)) throw Error('Ambiguous Feishu endpoint');
    endpoints.add(route);
    // An upstream rename must not lift an existing local denial or change the target of a known tool.
    if (
      (originals.has(name) && originals.get(name) !== route) ||
      (reserved.has(route) && reserved.get(route) !== name)
    )
      continue;
    const risk = classify(operation);
    // Prefer operation-specific user scopes to broad product grants during incremental consent.
    const score = (s: string) =>
      (s.match(/[.:]/g)?.length ?? 0) + (/:(read|readonly|writeonly|write_only)$/.test(s) ? 1 : 0);
    const scopes = operation.scopes
      .filter((group) => group.length && !group.some((s) => /_as_(app|bot)$/.test(s)))
      .filter((group) => risk === 'read' || !group.every(isReadScope))
      .sort(([a], [b]) => score(b!) - score(a!));
    if (specialized.has(name) || !scopes.length) continue;
    tools.push(descriptor({ operation, name, title, service, risk, scopes, remote: false }));
  }
  for (const operation of localOperations) {
    const { name, title, service, risk, scopes } = operation;
    tools.push(descriptor({ operation, name, title, service, risk, scopes, remote: false }));
  }
  for (const [name, title, source] of remoteMessages) {
    const scopes =
      feishuMcpTools.find((t) => t.id === source)?.scopes ??
      tools.find((t) => t.name === source)?.scopes;
    if (scopes)
      tools.push(descriptor({ name, title, service: 'im', risk: 'read', scopes, remote: true }));
  }

  if (base) {
    for (const tool of tools) {
      // Automatic discovery uses a stable per-name opt-out even if the upstream schema changes.
      tool.id =
        base.byName.get(tool.name)?.id ??
        'mcp-catalog-' + createHash('sha256').update(tool.name).digest('hex').slice(0, 32);
    }
  }
  const byName = new Map(tools.map((t) => [t.name, t]));
  if (byName.size !== tools.length || feishuMcpTools.some((t) => byName.has(t.name)))
    throw Error('Duplicate Feishu MCP tool');
  const items = tools.map(({ id, name, title, service, risk, scopes }) => ({
    id,
    name,
    title,
    service,
    serviceTitle: services[service] ?? service,
    risk,
    scopes
  }));
  return { byName, items, services };
}

export const bundledCatalog = buildCatalog(catalogOperations, catalogServices);
export const feishuMcpCatalog = bundledCatalog.items;
export const catalogByName = bundledCatalog.byName;

// A changed contract gets a new opt-in. A previous explicit denial must still block
// automatic discovery until the owner explicitly enables the new contract.
const priorModules = new Map(
  Object.entries({
    'drive.user.subscription_status': 'mcp-catalog-85263d5d9c25f3c16d1be5a15b7a740c',
    'vc.meeting.get': 'mcp-catalog-6cfbeba26aae9886c94932eb2a3ad8ea',
    'mail.user_mailbox.draft.get': 'mcp-catalog-511824cc6417df1de4d5c98c711513d5',
    'mail.user_mailbox.draft.send': 'mcp-catalog-ed7a49da1bf3c9dde877af562bb9dd8e',
    'okr.cycle.objectives.create': 'mcp-catalog-20408f4329eccd6068808d18b1fd281a',
    'okr.objective.key_results.create': 'mcp-catalog-ea999645ce620978657d17915f347272',
    'okr.objectives.get': 'mcp-catalog-8bee09fa85d22c4686f7f47a5e46888d',
    'okr.key_results.get': 'mcp-catalog-54b158d9b21536e347b42bd5ff5d000c',
    'okr.objectives.patch': 'mcp-catalog-f951eaa2dc8085544e706a4435f7ec4e',
    'okr.key_results.patch': 'mcp-catalog-f6d8114d39a784621f948ce366e260ff',
    'slides.xml_presentation.history.revert': 'mcp-catalog-4fb423af890bab8345650489b92d35a1',
    'slides.xml_presentation.history.revert_status': 'mcp-catalog-365e7449760a881dcaac6f38f98c866b'
  }).map(([name, previous]) => [catalogByName.get(name)!.id, previous])
);

export function defaultModuleParent(module: string, disabledModules: readonly string[]) {
  if (!module.startsWith('mcp-') || module === automaticModule) return;
  if (module === catalogByName.get('drive.files.get_subscribe')!.id) return;
  const previous = priorModules.get(module);
  if (!previous || !disabledModules.includes(previous)) return automaticModule;
}

const domains = [...new Set(feishuMcpCatalog.map((t) => t.serviceTitle ?? t.service))];
export const discoveryDescription =
  '按当前账号授权发现飞书 MCP 工具，覆盖' +
  domains.join('、') +
  '等领域。传 query 搜索任务分组、参会人、云盘权限等，省略参数分页列出。传 name 查看参数定义，再按 capability 调用。';

const draftReader = catalogByName.get('mail.user_mailbox.draft.get')!;
const draftSender = catalogByName.get('mail.user_mailbox.draft.send')!;
function allowsRoute(enabled: readonly string[], route: string, module: string) {
  return (
    !enabled.length ||
    (enabled.includes(route) && (module !== draftSender.id || enabled.includes(catalogRoutes.read)))
  );
}

export function granted(
  exec: ConnectorExec,
  operation: string,
  module: string,
  scopes: string[][]
) {
  const grant = exec.grant;
  return (
    !!grant &&
    (!grant.enabledOperations.length || grant.enabledOperations.includes('discover')) &&
    !grant.disabledModules.includes(module) &&
    (module !== draftSender.id || !grant.disabledModules.includes(draftReader.id)) &&
    allowsRoute(grant.enabledOperations, operation, module) &&
    scopes.some(
      (group) => group.length > 0 && group.every((scope) => grant.grantedScopes.includes(scope))
    )
  );
}

export function authorizedCatalogTool(
  name: string,
  exec: ConnectorExec,
  route: string,
  catalog = bundledCatalog
) {
  const tool = catalog.byName.get(name);
  if (!tool || catalogRoutes[tool.risk] !== route || !granted(exec, route, tool.id, tool.scopes))
    throw new ConnectorInvokeError(
      'feishu_mcp_not_available',
      '此工具未获授权或调用入口不匹配，请重新发现当前账号可用的飞书工具。'
    );
  return tool;
}

export function availableCatalog(enabledOperations: readonly string[], catalog = bundledCatalog) {
  if (enabledOperations.length && !enabledOperations.includes('discover')) return [];
  return catalog.items.filter((tool) =>
    allowsRoute(enabledOperations, catalogRoutes[tool.risk], tool.id)
  );
}

export const catalogScopeClasses = new Map<
  string,
  Set<
    'personal-read' | 'enterprise-read' | 'personal-write' | 'enterprise-write' | 'external-write'
  >
>();
for (const tool of catalogByName.values()) {
  for (const scope of tool.scopes.flat()) {
    const classes = catalogScopeClasses.get(scope) ?? new Set();
    if (tool.write && !isReadScope(scope)) {
      classes.add('personal-write');
      classes.add('enterprise-write');
      classes.add('external-write');
    } else {
      classes.add('personal-read');
      classes.add('enterprise-read');
    }
    catalogScopeClasses.set(scope, classes);
  }
}
