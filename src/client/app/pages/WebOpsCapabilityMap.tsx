import { Share2 } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@keeco/components/basic';
import {
  CommunityCapabilityContribution,
  canContribute,
  useCommunityConnection,
  useCommunityTime
} from '@keeco/plugins/linkee-community/client';
import type { LinkeeCommunityStatus, SessionPluginSelection } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { pluginCatalogKey } from './pluginDirectory';
import { localText, type PluginPackage } from './pluginLibraryPresentation';
import {
  webOpsActionCopy,
  webOpsContributionDescription,
  webOpsInstallReceipt,
  webOpsLayers,
  webOpsNodeState,
  webOpsPrefill,
  webOpsProducts,
  webOpsSessionItem,
  type WebOpsNodeState,
  type WebOpsProductKey
} from '../session/webOpsModel';
import { useSessionPluginCatalog } from '../plugins/catalog/useSessionPlugins';
import './WebOpsCapabilityMap.css';

interface MapProps {
  /** The plugin directory's merged catalog; product rows are looked up by catalog key. */
  catalog: PluginPackage[];
  language: string;
  /** Directory install status per package (catalogStatus over the page's installations). */
  statusOf: (pkg: PluginPackage) => string;
  /** Directory navigation: plugin detail href and router push, with list context preserved. */
  href: (plugin: string | null) => string;
  go: (path: string, state?: { state: unknown }) => void;
  contextOf: (packageKey: string) => unknown;
}

const stateLabels: Record<WebOpsNodeState, string> = {
  absent: '未装',
  'needs-activation': '未授权',
  ready: '已装'
};

/**
 * 插件库「Web 操作」聚合能力卡：browser、computer、appweave、klein 四产品
 * 按「观察→理解→执行」三层排布。状态与入口全部来自现有目录与安装态接口，
 * 不新增后端表；每个节点的下一步只导向安装、授权或一次预填指令。
 */
export function WebOpsCapabilityMap({
  catalog,
  language,
  statusOf,
  href,
  go,
  contextOf
}: MapProps) {
  const sessionCatalog = useSessionPluginCatalog(true);
  const connection = useCommunityConnection(true);
  const now = useCommunityTime();
  const [contributeFor, setContributeFor] = useState<WebOpsProductKey>();
  // The community row is a union; one narrow variable keeps the drawer props honest.
  const community: LinkeeCommunityStatus | undefined = connection.data?.enabled
    ? connection.data
    : undefined;
  const productOf = (key: WebOpsProductKey) => catalog.find((pkg) => pluginCatalogKey(pkg) === key);
  const items = sessionCatalog.data?.items;
  const stateOf = (key: WebOpsProductKey, pkg: PluginPackage | undefined): WebOpsNodeState => {
    if (!pkg) return 'absent';
    return webOpsNodeState(statusOf(pkg), pkg, webOpsSessionItem(pkg, items));
  };
  const openDetail = (pkg: PluginPackage) =>
    go(href(pkg.packageKey), { state: contextOf(pkg.packageKey) });
  // 直达 = 会话预填指令 + 同一状态通道携带插件选择，让指令触达插件的真实
  // session operation（SessionPage 把 location.state.sessionPlugins 解析为
  // prefill.plugins，走既有 attach 链，不新增协议）。
  const launch = (actionId: string, selection: SessionPluginSelection | undefined) =>
    go('/session', {
      state: {
        launchPrompt: webOpsPrefill(actionId),
        ...(selection ? { sessionPlugins: [selection] } : {})
      }
    });
  const contributeAllowed = (key: WebOpsProductKey, pkg: PluginPackage | undefined) => {
    if (!pkg || (key !== 'appweave' && key !== 'klein')) return false;
    return Boolean(
      community && canContribute(community, 'plugins', now) && stateOf(key, pkg) === 'ready'
    );
  };
  return (
    <section className="webops-path" aria-label={interfaceCopy('Web 操作能力路径')}>
      <header className="webops-path-header">
        <h2>{interfaceCopy('Web 操作能力路径')}</h2>
        <p>
          {interfaceCopy(
            '从观察网页与桌面，到理解业务，再到执行与产出。先安装产品，再授权会话使用，最后从这里直达能力。'
          )}
        </p>
      </header>
      <div className="webops-path-layers">
        {webOpsLayers.map((layer) => (
          <div className="webops-path-layer" key={layer.key}>
            <div className="webops-path-layer-name" data-layer={layer.key}>
              {interfaceCopy(layer.label)}
            </div>
            <ul className="webops-path-nodes">
              {layer.nodes.map((node) => {
                const pkg = productOf(node.product);
                const item = pkg ? webOpsSessionItem(pkg, items) : undefined;
                const nodeState: WebOpsNodeState = pkg ? stateOf(node.product, pkg) : 'absent';
                const actions = pkg
                  ? node.actions.flatMap((actionId) => {
                      const copy = webOpsActionCopy(pkg, actionId, language);
                      return copy ? [{ id: actionId, title: copy.title }] : [];
                    })
                  : [];
                const direct =
                  pkg && nodeState === 'ready' && actions.length ? actions[0]!.id : undefined;
                return (
                  <li
                    className="webops-path-node"
                    key={`${layer.key}:${node.product}`}
                    data-state={nodeState}
                  >
                    <div className="webops-path-node-head">
                      <span className="webops-path-node-product">
                        {interfaceCopy(
                          webOpsProducts.find((product) => product.key === node.product)!.label
                        )}
                      </span>
                      <span className="webops-path-node-state">
                        {interfaceCopy(stateLabels[nodeState])}
                      </span>
                    </div>
                    {actions.length ? (
                      <ul className="webops-path-node-actions">
                        {actions.map((action) => (
                          <li key={action.id} title={action.title}>
                            {action.title}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="webops-path-node-actions webops-path-node-tool">
                        {interfaceCopy(
                          node.tool === 'computer' ? '桌面观察与操作' : '网页观察与操作'
                        )}
                      </p>
                    )}
                    <div className="webops-path-node-entry">
                      {pkg &&
                        (nodeState === 'ready' && direct ? (
                          <Button type="link" onClick={() => launch(direct, item?.selection)}>
                            {interfaceCopy('直达')}
                          </Button>
                        ) : (
                          <Button type="link" onClick={() => openDetail(pkg)}>
                            {interfaceCopy(
                              nodeState === 'ready'
                                ? '查看'
                                : nodeState === 'absent'
                                  ? '安装'
                                  : '去授权'
                            )}
                          </Button>
                        ))}
                      {pkg && layer.key === 'execute' && contributeAllowed(node.product, pkg) && (
                        <Button
                          type="link"
                          icon={<Share2 size={14} aria-hidden />}
                          onClick={() => setContributeFor(node.product)}
                        >
                          {interfaceCopy('投稿到社区')}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
      {(['appweave', 'klein'] as const).map((key) => {
        const pkg = productOf(key);
        if (!pkg || contributeFor !== key || !contributeAllowed(key, pkg) || !community)
          return null;
        const receipt = webOpsInstallReceipt(pkg, language);
        return (
          <div key={key}>
            <p className="webops-path-receipt" role="note">
              {interfaceCopy('安装回执')} · {receipt.name} {receipt.version} ·{' '}
              <code>{receipt.digest.slice(0, 12)}</code>
              {interfaceCopy('（静态展示，本期不随投稿披露）')}
            </p>
            <CommunityCapabilityContribution
              kind="plugins"
              publisherId={community.account?.id ?? ''}
              attribution={community.attribution}
              submissionsUrl={community.submissionsUrl}
              open
              onClose={() => setContributeFor(undefined)}
              onError={() => void connection.refetch()}
              defaults={{
                name: receipt.name,
                key: pluginCatalogKey(pkg),
                version: receipt.version || '1.0.0',
                protocol: 'native',
                summary: localText(pkg.summary, language) || receipt.name,
                description: webOpsContributionDescription(pkg, language)
              }}
            />
          </div>
        );
      })}
    </section>
  );
}
