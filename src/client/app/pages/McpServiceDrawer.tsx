import { CapabilityRecordHeader } from '@keeco/components/advanced/market/PluginDetailLayout';
import { Drawer, InlineTabs, Tag } from '@keeco/components/basic';
import type { McpRegistryEntry } from '@keeco/contracts';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { pluginStatusLabels } from '@keeco/shared/pluginUI/pluginStatusLabels';
import { useState } from 'react';
import { catalogConnectionPresentation } from '../plugins/catalog/managementContributions';
import { localText } from './pluginLibraryPresentation';
import { PluginMcpSharing } from './PluginMcpSharing';
import { PluginMemberTags } from './PluginMemberTags';
import { StandardPluginManagement, useManagedInstallation } from './StandardPluginManagement';

export type ManagedService = Exclude<McpRegistryEntry, { kind: 'discovered' }>;

export function serviceIdentifier(entry: McpRegistryEntry) {
  if (entry.kind === 'embedded') return entry.serviceKey;
  if (entry.kind === 'discovered') return entry.url;
  return JSON.stringify([
    entry.installationId,
    entry.kind === 'connection' ? entry.componentId : entry.kind
  ]);
}
export function ServiceRoles({ role }: { role: McpRegistryEntry['role'] }) {
  return (
    <span className="mcp-role-tags">
      <span className="mcp-visually-hidden">{copy('KeeCo 角色')}</span>
      {role !== 'client' && (
        <Tag variant="filled" color="geekblue" title="KeeCo Server">
          Server
        </Tag>
      )}
      {role !== 'server' && (
        <Tag variant="filled" color="purple" title="KeeCo Client">
          Client
        </Tag>
      )}
    </span>
  );
}
export function McpServiceDrawer({
  entry,
  name,
  local,
  ownerKey,
  onClose
}: {
  entry: ManagedService;
  name: string;
  local: boolean;
  ownerKey: string;
  onClose(): void;
}) {
  const language = useInterfaceLanguage();
  const [issuing, setIssuing] = useState(false);
  const installed = entry.kind !== 'embedded';
  const installationId = installed ? entry.installationId : entry.serviceKey;
  const packageKey = installed ? entry.packageKey : entry.serviceKey;
  const installation = useManagedInstallation(installed ? packageKey : '', installationId);
  const observed = installation.data?.installations[0]?.installation.observedState;
  const active =
    entry.kind === 'embedded' ||
    (entry.kind === 'connection' ? entry.connected : observed === 'active');
  const status =
    entry.kind === 'connection'
      ? copy(active ? '已连接' : '未连接')
      : entry.kind === 'embedded'
        ? copy('已启用')
        : observed && pluginStatusLabels[observed];
  const version = installed ? entry.packageSource?.version : entry.version;
  const tabs = [];
  if (local && entry.kind !== 'connection') {
    tabs.push({
      key: 'clients',
      label: copy('客户端授权'),
      children: (
        <PluginMcpSharing
          serviceName={name}
          drawer
          installationId={installationId}
          packageKey={packageKey}
          ownerKey={ownerKey}
          onIssuing={setIssuing}
          onComplete={onClose}
        />
      )
    });
  }
  if (installed) {
    tabs.push({
      key: 'settings',
      label: copy(entry.kind === 'connection' ? '连接设置' : '服务设置'),
      disabled: issuing,
      children: (
        <StandardPluginManagement
          packageKey={packageKey}
          installationId={installationId}
          registrySettings={{ publisher: entry.packageSource?.publisher }}
          connectionPresentation={
            entry.kind === 'connection'
              ? catalogConnectionPresentation(packageKey, entry.componentId)
              : undefined
          }
          connectionOnly={
            entry.kind === 'connection' && /^custom-mcp-[a-f0-9]{40}$/.test(packageKey)
          }
        />
      )
    });
  }
  return (
    <Drawer
      open
      overlaySize="standard"
      rootClassName="mcp-service-drawer"
      classNames={{ header: 'mcp-drawer-header', body: 'mcp-drawer-body' }}
      onClose={() => {
        if (!issuing) onClose();
      }}
      closable={{ placement: 'end', disabled: issuing }}
      keyboard={!issuing}
      mask={{ closable: !issuing }}
      title={
        <CapabilityRecordHeader
          compact
          name={name}
          description={entry.kind === 'connection' ? localText(entry.summary, language) : undefined}
          icon={<CapabilityCatalogMark category="mcp" src={entry.icon} />}
          titleTags={
            <>
              <ServiceRoles role={entry.role} />
              {entry.kind === 'connection' && <PluginMemberTags tags={entry.localizedTags} />}
              {status && (
                <Tag variant="filled" color={active ? 'success' : 'default'}>
                  {status}
                </Tag>
              )}
            </>
          }
          publisher={[
            copy(
              installed ? (entry.kind === 'connection' ? '已安装组件' : '宿主插件') : '宿主内嵌'
            ),
            version && (version.startsWith('v') ? version : 'v' + version)
          ]
            .filter(Boolean)
            .join(' · ')}
        />
      }
    >
      <InlineTabs
        className={tabs.length === 1 ? 'mcp-drawer-tabs mcp-single-pane' : 'mcp-drawer-tabs'}
        classNames={{ header: 'mcp-tabs-nav', body: 'mcp-tabs-body', content: 'mcp-tabs-pane' }}
        items={tabs}
      />
    </Drawer>
  );
}
