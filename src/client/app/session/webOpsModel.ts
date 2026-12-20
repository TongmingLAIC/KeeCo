import {
  sessionPluginSelectionKey,
  type SessionPluginSelection,
  storedBuiltinPackageName
} from '@keeco/contracts';
import type { ComputerUseStatus } from '@keeco/shared/api/interactions';
import type { ExecutionPluginCatalogItemView } from '../../shared/api/types';
import type { Localized, PluginPackage } from '../pages/pluginLibraryPresentation';

/** Products the Web operations capability path covers, in display order. */
export type WebOpsProductKey = 'browser' | 'computer' | 'appweave' | 'klein';

/** The approved path language: observation, understanding, execution. */
export type WebOpsLayerKey = 'observe' | 'understand' | 'execute';

/** One node's availability: 未装 / 未授权 / 已装. */
export type WebOpsNodeState = 'absent' | 'needs-activation' | 'ready';

export interface WebOpsNodeSpec {
  product: WebOpsProductKey;
  /** Declared public actions this node names, in display order. */
  actions: string[];
  /** Host tool entry the node opens instead of a declared action. */
  tool?: 'browser' | 'computer';
}

export interface WebOpsLayerSpec {
  key: WebOpsLayerKey;
  label: string;
  nodes: WebOpsNodeSpec[];
}

export const webOpsLayers: readonly WebOpsLayerSpec[] = [
  {
    key: 'observe',
    label: '观察',
    nodes: [
      { product: 'browser', actions: [], tool: 'browser' },
      { product: 'computer', actions: [], tool: 'computer' },
      { product: 'appweave', actions: ['appweave.capture'] },
      { product: 'klein', actions: ['klein.observe'] }
    ]
  },
  {
    key: 'understand',
    label: '理解',
    nodes: [
      { product: 'appweave', actions: ['appweave.context.prepare', 'appweave.semantic.prepare'] },
      { product: 'klein', actions: ['klein.inspect', 'klein.draft'] }
    ]
  },
  {
    key: 'execute',
    label: '执行',
    nodes: [
      { product: 'browser', actions: [], tool: 'browser' },
      { product: 'computer', actions: [], tool: 'computer' },
      { product: 'appweave', actions: ['appweave.task.collect', 'appweave.skills.export'] },
      { product: 'klein', actions: ['klein.compile', 'klein.install'] }
    ]
  }
];

export const webOpsProducts: readonly { key: WebOpsProductKey; label: string }[] = [
  { key: 'browser', label: '浏览器' },
  { key: 'computer', label: 'Computer Use' },
  { key: 'appweave', label: '灵玑织语' },
  { key: 'klein', label: '灵玑拓镜' }
];

/** Catalog identity of each product; keys match pluginCatalogKey / builtin keys. */
export const webOpsCatalogKeys: Readonly<Record<WebOpsProductKey, string>> = {
  browser: 'browser',
  computer: 'computer',
  appweave: 'appweave',
  klein: 'klein'
};

/**
 * Host platform tools: they ship with the host and their lifecycle is
 * activation, not installation, so 未装 vocabulary never applies to them.
 */
export const webOpsPlatformTools: ReadonlySet<WebOpsProductKey> = new Set(['browser', 'computer']);

/** The one action each dock button drives, in dock order. */
export const webOpsDockActions = ['appweave.capture', 'klein.draft'] as const;

export function webOpsProductLabel(key: WebOpsProductKey) {
  return webOpsProducts.find((product) => product.key === key)!.label;
}

/** Localized copy of one declared public action; declared translations win over source text. */
export function webOpsActionCopy(
  pkg: PluginPackage,
  actionId: string,
  language: string
): { title: string; description: string } | undefined {
  const action = (pkg.publicActions ?? []).find((entry) => entry.id === actionId);
  if (!action) return undefined;
  const translations = action.translations ?? {};
  const localized =
    translations[language] ??
    translations[language.split('-')[0]!] ??
    translations['zh-CN'] ??
    translations.en;
  return {
    title: localized?.title ?? action.title,
    description: localized?.description ?? action.description
  };
}

/** Session catalog row of one package, when the product is attachable in conversations. */
export function webOpsSessionItem(
  pkg: Pick<PluginPackage, 'packageKey'>,
  items: readonly ExecutionPluginCatalogItemView[] | undefined
) {
  const key = storedBuiltinPackageName(pkg.packageKey);
  return items?.find((item) => storedBuiltinPackageName(item.packageKey ?? '') === key);
}

/** Authorization is a session fact: the product must be attachable and configured. */
export function webOpsAuthorized(item: ExecutionPluginCatalogItemView | undefined) {
  if (!item) return false;
  if (item.availability !== 'ready' || !item.selectable) return false;
  return (
    !item.configurationRequired ||
    item.configurationStatus === 'configured' ||
    item.configurationStatus === 'active' ||
    item.configurationStatus === 'not_required'
  );
}

/**
 * 未装 / 未授权 / 已装 from catalog facts only. `status` is the catalogStatus
 * result; platform products without a session row count as ready when active.
 * `product` marks platform tools (browser, computer): a missing catalog row or
 * missing platform facts still means 未启用, never 未装 — there is nothing to
 * install, only the host capability to activate.
 */
export function webOpsNodeState(
  status: string,
  pkg: PluginPackage,
  item: ExecutionPluginCatalogItemView | undefined,
  product?: WebOpsProductKey
): WebOpsNodeState {
  const platform = pkg.platformState ?? pkg.runtimeControl;
  if (platform) {
    // Platform tools (browser, computer) have no session catalog row of their own.
    if (pkg.platformState === 'active' || pkg.runtimeControl?.active) return 'ready';
    return 'needs-activation';
  }
  if (product && webOpsPlatformTools.has(product)) return 'needs-activation';
  if (status !== 'active') {
    return 'absent';
  }
  return webOpsAuthorized(item) ? 'ready' : 'needs-activation';
}

/**
 * Whether Computer Use can actually drive this host once activated: a driver
 * pin failure or a non-macOS host is a platform fact, not a transient error.
 * Mirrors the session start face's classification of the same status payload.
 */
export function webOpsComputerDriverBlocked(
  status: Pick<ComputerUseStatus, 'gates' | 'capabilities'> | undefined
): boolean {
  if (!status) return false;
  const driverUnavailable =
    status.gates?.driver !== undefined && status.gates.driver !== 'verified';
  const nonDarwinHost = status.capabilities != null && status.capabilities.platform.os !== 'macos';
  return driverUnavailable || nonDarwinHost;
}

/**
 * The composer instruction one dock button or path node stages. The leading
 * `/operation` token is ordinary message text: an unknown token is prose for
 * the assistant, so the send still walks the normal session approval chain.
 */
export function webOpsPrefill(actionId: string) {
  const directives: Record<string, string> = {
    'appweave.capture': '请用织语在当前网站标签页录制我要执行的操作，并采集页面与接口证据。',
    'klein.draft': '请用拓镜为当前网站起草工作流，业务步骤是：'
  };
  return `/${actionId} ${directives[actionId] ?? ''}`.trimEnd();
}

/**
 * Join the named plugin to the session composition through the ordinary
 * selection owner, so a dock prefill can reach the plugin's real session
 * operation instead of dying as prose the model cannot route. Existing pins of
 * the same plugin keep their identity and only gain the missing operations;
 * the 32-pin composition cap is enforced the same way as manual selection.
 */
export function mergeWebOpsPin(
  pins: SessionPluginSelection[],
  selection: SessionPluginSelection,
  operations: string[]
): SessionPluginSelection[] {
  const key = sessionPluginSelectionKey(selection);
  if (pins.some((pin) => sessionPluginSelectionKey(pin) === key))
    return pins.map((pin) =>
      sessionPluginSelectionKey(pin) === key
        ? { ...pin, operations: [...new Set([...pin.operations, ...operations])] }
        : pin
    );
  return pins.length < 32 ? [...pins, { ...selection, operations }] : pins;
}

/** Localized one-line description a package contributes to a community submission. */
export function webOpsContributionDescription(pkg: PluginPackage, language: string): string {
  const groups = pkg.capabilityGroups ?? [];
  const lines = groups.map((group) => {
    const translations = group.translations ?? {};
    const title = translations[language]?.title ?? translations['zh-CN']?.title ?? group.title;
    const summary =
      translations[language]?.summary ?? translations['zh-CN']?.summary ?? group.summary;
    return `- ${title}：${summary}（${group.capabilities.join('、')}）`;
  });
  return [pkg.summary ? String(localizedPackageText(pkg.summary, language)) : '', ...lines]
    .filter(Boolean)
    .join('\n');
}

function localizedPackageText(value: Localized, language: string): string {
  if (typeof value === 'string') return value;
  return value[language] ?? value[language.split('-')[0]!] ?? value['zh-CN'] ?? value.en ?? '';
}

/** Static install receipt facts shown next to the community entry; nothing is fabricated. */
export function webOpsInstallReceipt(
  pkg: PluginPackage,
  language: string
): { name: string; version: string; digest: string } {
  return {
    name: localizedPackageText(pkg.name ?? '', language) || pkg.packageKey,
    version: pkg.originalVersion ?? '',
    digest: pkg.digest
  };
}
