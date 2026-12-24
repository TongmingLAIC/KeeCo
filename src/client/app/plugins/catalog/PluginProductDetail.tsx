import {
  PluginDetailLayout,
  type PluginDetailSection
} from '@keeco/components/advanced/market/PluginDetailLayout';
import { PluginVersionSection } from '@keeco/components/advanced/market/PluginVersionSection';
import { Button, ProductTags } from '@keeco/components/basic';
import type { PluginDocumentationFile } from '@keeco/contracts';
import { formatFullDateTime } from '@keeco/shared/domain';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { MessageCircle } from 'lucide-react';
import { type ReactNode } from 'react';
import { catalogProductDisplay } from './productDetailContributions';
import { PluginAvailabilityStatus } from './PluginAvailabilityStatus';
import { PluginBundledContents } from './PluginBundledContents';
import { PluginDocumentation } from './PluginDocumentation';
import { PluginIdentityIcon } from './PluginIdentityIcon';
import { catalogCommand } from './catalogCommands';
import './commandPlugin.css';
import { PluginScenarioShowcase } from './PluginScenarioShowcase';
import type { ProductDetailProps } from './localizedProductProps';
import { pluginScenarios } from './pluginScenarios';
import { displayProductTags } from './pluginProductTags';
import { usePluginProductDisplay } from './productPresentation';

const versionActionCodes = new Set([
  'install',
  'preview-install',
  'install-and-import',
  'import',
  'enable',
  'activate',
  'deactivate',
  'update',
  'upgrade',
  'uninstall'
]);
const actionLabels: Record<string, string> = {
  get install() {
    return interfaceCopy('安装');
  },
  get 'preview-install'() {
    return interfaceCopy('预检安装');
  },
  get 'install-and-import'() {
    return interfaceCopy('引入并安装');
  },
  get enable() {
    return interfaceCopy('启用');
  },
  get manage() {
    return interfaceCopy('管理');
  },
  get import() {
    return interfaceCopy('引入目录');
  },
  get configure() {
    return interfaceCopy('配置');
  },
  get activate() {
    return interfaceCopy('启用');
  },
  get deactivate() {
    return interfaceCopy('停用');
  },
  get update() {
    return interfaceCopy('更新');
  },
  get upgrade() {
    return interfaceCopy('升级');
  },
  get uninstall() {
    return interfaceCopy('卸载');
  },
  get select() {
    return interfaceCopy('选择');
  },
  get view() {
    return interfaceCopy('查看');
  }
};
const blockerLabels: Record<string, string> = {
  get already_installed() {
    return interfaceCopy('已安装');
  },
  get explicit_upgrade_required() {
    return interfaceCopy('已安装其他版本');
  },
  get permission_denied() {
    return interfaceCopy('没有安装此插件的权限。');
  },
  get standard_package_binding_unavailable() {
    return interfaceCopy('此目录项尚未提供可执行的安装内容。');
  }
};

export function PluginProductDetail({
  document,
  documentationFiles,
  onBack,
  backLabel,
  onAction,
  children,
  installationContent,
  statusContent,
  pendingAction,
  capabilityContent,
  sections,
  onTry,
  lifecycleActions
}: ProductDetailProps & {
  installationContent?: ReactNode;
  statusContent?: ReactNode;
  pendingAction?: boolean;
  capabilityContent?: ReactNode;
  sections?: PluginDetailSection[];
  onTry?: (prompt: string) => void;
  lifecycleActions?: ReactNode;
  documentationFiles?: PluginDocumentationFile[];
}) {
  useInterfaceLanguage();
  const { release } = document;
  const product = usePluginProductDisplay(document.product);
  const detail = catalogProductDisplay(product);
  const commandIdentity = catalogCommand(product);
  const examples = pluginScenarios(product);
  const usage = product.publisherOrigin === 'third-party' ? product.documentation : undefined;
  const actions = document.actions.filter(
    (action) =>
      action.code !== 'view' &&
      onAction &&
      !(
        installationContent &&
        action.code === 'install' &&
        action.blockers.some((blocker) =>
          ['already_installed', 'explicit_upgrade_required'].includes(blocker)
        )
      )
  );
  const version =
    release?.version &&
    /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(release.version)
      ? release.version.replace(/^v/, '')
      : undefined;
  const versionActions = actions.filter((action) => versionActionCodes.has(action.code));
  const productActions = actions.filter((action) => !versionActionCodes.has(action.code));
  const actionButton = (action: (typeof actions)[number]) => (
    <Button
      key={action.code}
      autoInsertSpace={false}
      {...(action.code === 'install' || action.code === 'import'
        ? { type: 'primary' as const }
        : { variant: 'outlined' as const })}
      danger={action.code === 'uninstall'}
      disabled={!action.executable || pendingAction}
      loading={pendingAction && action.code === 'install'}
      onClick={() => onAction?.(action.code)}
    >
      {actionLabels[action.code] ?? action.code}
    </Button>
  );
  const actionBlockers = (action: (typeof actions)[number]) =>
    action.blockers.length > 0 && (
      <p key={`blocker-${action.code}`}>
        {action.blockers.map((code) => blockerLabels[code] ?? code).join('；')}
      </p>
    );
  const trial = onTry && examples[0] && (
    <Button type="primary" icon={<MessageCircle size={16} />} onClick={() => onTry('')}>
      {interfaceCopy('立即试用')}
    </Button>
  );
  return (
    <PluginDetailLayout
      name={product.name}
      titleTags={
        <>
          <ProductTags tags={displayProductTags(document)} />
          {commandIdentity && <code className="catalog-command">{commandIdentity.command}</code>}
        </>
      }
      publisher={product.publisher}
      status={<PluginAvailabilityStatus document={document} details />}
      description={product.summary}
      icon={<PluginIdentityIcon product={product} />}
      onBack={onBack}
      backLabel={backLabel}
      references={product.references}
      facts={[
        ...(product.sceneTags.some(isUserTag)
          ? [
              {
                label: interfaceCopy('分类'),
                value: product.sceneTags.filter(isUserTag).join('、')
              }
            ]
          : []),
        ...(product.publisher
          ? [{ label: interfaceCopy('发布者'), value: product.publisher }]
          : []),
        ...(release?.publishedAt && Number.isFinite(Date.parse(release.publishedAt))
          ? [{ label: interfaceCopy('发布日期'), value: formatFullDateTime(release.publishedAt) }]
          : [])
      ]}
      showcase={<PluginScenarioShowcase product={product} examples={examples} onTry={onTry} />}
      actions={
        (trial || productActions.length > 0) && (
          <>
            {trial}
            {productActions.map((action) => (
              <div key={action.code}>
                {actionButton(action)}
                {actionBlockers(action)}
              </div>
            ))}
          </>
        )
      }
      management={installationContent}
      sections={
        sections ?? [
          {
            key: 'overview',
            label: interfaceCopy('介绍'),
            children:
              documentationFiles?.length ||
              (usage?.trim() && usage.trim() !== product.summary?.trim()) ? (
                <PluginDocumentation
                  key={`${product.sourceNamespace}:${product.packageKey}:${release?.releaseDigest ?? 'current'}`}
                  files={documentationFiles ?? []}
                  markdown={usage}
                  documentTitle={product.name}
                  presentation="reading"
                />
              ) : null
          },
          ...(detail.sections ?? []),
          {
            key: 'capabilities',
            label: interfaceCopy('能力与权限'),
            children: (
              <>
                <PluginBundledContents features={detail.features} />
                {capabilityContent}
                {release?.permissionSummary.length ? (
                  <ul>
                    {release.permissionSummary.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  <p>
                    {product.distributionSource === 'bundled'
                      ? interfaceCopy(
                          detail.permission ?? '访问范围由当前账号及所用功能的权限控制。'
                        )
                      : interfaceCopy('当前目录未提供权限清单，安装时以实际确认内容为准。')}
                  </p>
                )}
                {release?.compatibility.platforms?.length ? (
                  <p>
                    {interfaceCopy('运行环境')}：{release.compatibility.platforms.join('、')}
                  </p>
                ) : null}
              </>
            )
          }
        ]
      }
    >
      {(version || lifecycleActions || versionActions.length > 0) && (
        <PluginVersionSection
          version={version}
          actions={
            (lifecycleActions || versionActions.length > 0) && (
              <>
                {lifecycleActions}
                {versionActions.map(actionButton)}
              </>
            )
          }
        >
          {versionActions.map(actionBlockers)}
        </PluginVersionSection>
      )}
      {statusContent}
      {children}
    </PluginDetailLayout>
  );
}

function isUserTag(tag: string) {
  return !['Cordis', '运行时', '原生插件'].includes(tag);
}
