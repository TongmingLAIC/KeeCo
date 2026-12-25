import { catalogDetailTools, type SessionCatalogItem } from '@keeco/contracts';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import type { BoundTool, ModelToolSpec } from '@keeco/agent-runtime';

export const defaultToolSearchLimit = 5;
export const defaultToolSearchBytes = 10_000;
/** An unknown name and a denied one read alike. */
export const toolDiscoveryUnavailableMessage = (
  names: readonly string[],
  closest: readonly string[] = []
) =>
  `Only tools currently available for this run can be discovered. Not available: ${names.join(', ')}. ` +
  (closest.length
    ? `Closest available names: ${closest.join(', ')}.`
    : 'Do not retry these names. Use query once to search by purpose.');

/** What a definition adds to every later model request. */
export function toolDefinitionBytes(name: string, description = '', parameters: unknown = {}) {
  return utf8ByteLength(JSON.stringify({ name, description, parameters }));
}

/** Matches left out of a load, for a follow-up by exact name instead of another search. */
export function unloadedTools(
  tools: readonly { readonly id: string; readonly description?: string | undefined }[]
) {
  return tools.slice(0, 20).map((tool) => ({
    name: tool.id,
    purpose: Array.from((tool.description ?? '').replace(/\s+/g, ' ').trim())
      .slice(0, 120)
      .join('')
  }));
}

/** A purpose search can return a single oversized match. An automatic load
 * must stay within budget, leaving oversized operations available by name.
 * A stated limit counts definitions; it never widens the byte budget. */
export function selectToolNames(
  names: readonly string[],
  tools: readonly ModelToolSpec[],
  limit?: number | 'automatic'
): string[] {
  const count = typeof limit === 'number' ? limit : defaultToolSearchLimit;
  const byName = new Map(tools.map((tool) => [tool.id, tool]));
  const selected: string[] = [];
  let bytes = 0;
  let operationsFull = false;
  for (const name of names) {
    const detail = limit === 'automatic' && catalogDetailTools.includes(name);
    if (operationsFull && !detail) continue;
    const tool = byName.get(name);
    if (!tool) continue;
    const size = toolDefinitionBytes(name, tool.description, tool.inputSchema);
    if ((selected.length || limit === 'automatic') && bytes + size > defaultToolSearchBytes) {
      if (limit !== 'automatic') break;
      // An oversized operation still permits its small, independent detail definition and vice versa.
      if (!detail) operationsFull = true;
      continue;
    }
    selected.push(name);
    bytes += size;
    if (selected.length === count) break;
  }
  return selected;
}

export const sessionSource = /会话|聊天记录|对话记录|\b(?:sessions?|chat history)\b/iu;
export function publicWebLookup(query: string): 'search' | 'fetch' | undefined {
  if (
    sessionSource.test(query) ||
    /本地|聊天|对话|工作区|项目文件|我的消息|收件箱|离线|(?:不要|不用|禁止|无需|别)(?:联网|上网|搜索|访问|打开链接)|\b(?:local|workspace|files?|chats?|inbox|offline|no web search|(?:do not|don't) (?:browse|search|open|fetch|use the web))\b/iu.test(
      query
    )
  )
    return;
  if (/https?:\/\//iu.test(query)) return 'fetch';
  if (
    /新闻(?!稿)|实时(?:资讯|行情)|最新消息|有消息[吗么]|(?:上网|网络|联网|网页)(?:检索|搜|查)|\b(?:news|(?:web|internet|online)[ ._-]+search|search (?:the )?(?:web|internet|online)|latest updates?)\b/iu.test(
      query
    )
  )
    return 'search';
}

export function sessionCatalogOwnsTool(
  item: SessionCatalogItem,
  pin: BoundTool,
  moduleForCapability?: (id: string) => string | undefined
): boolean {
  if (item.kind !== 'plugin' && item.kind !== 'mcp') return false;
  const selection = pin.sessionPlugin;
  const installed = selection && 'installationId' in selection;
  if (installed && selection.installationId !== item.id) return false;
  // A Bundle and its MCP servers can share one installation. The sealed
  // provider, not a tool name or the package key, distinguishes their actions.
  if (pin.plugin)
    return (
      pin.plugin.installationId === item.id &&
      item.kind === (pin.plugin.provider?.protocol === 'mcp' ? 'mcp' : 'plugin')
    );
  // Historical selections can have only an installation pin.
  if (installed) return true;
  if (item.kind === 'mcp') return false;
  const module = moduleForCapability?.(pin.capability);
  return (
    !!item.providerKey &&
    (pin.cordis?.packageKey === item.providerKey ||
      pin.sessionPluginProduct?.packageKey === item.providerKey ||
      !!item.nativeOperations?.includes(pin.capability) ||
      (!!module && !!item.nativeOperations?.some((name) => moduleForCapability?.(name) === module)))
  );
}
