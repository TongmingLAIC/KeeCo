import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Suspense } from 'react';
import type { WorkspaceResourceLauncherProps } from '@keeco/shared/pluginUI/workspaceResource';
import { useAppSitePreferences } from '../sitePreferences';
import { useWorkspaceTabVisible } from './WorkspaceTabVisibility';
import {
  readResourceTab,
  workspaceResourcePolicy,
  workspaceResources,
  type WorkspaceResourceTab
} from './workspaceResourceRegistry';

export function workspaceResourceContribution(id: string) {
  return workspaceResources.find((item) => item.id === id);
}

export function WorkspaceResourceLaunchers({
  target,
  onOpen
}: {
  target: WorkspaceResourceLauncherProps['target'];
  onOpen: (tab: WorkspaceResourceTab) => boolean;
}) {
  return (
    <>
      {workspaceResources.map(({ id, Launcher }) =>
        Launcher ? (
          <Launcher
            key={id}
            target={target}
            onOpen={(resource) => {
              const tab = readResourceTab({
                version: 1,
                provider: id,
                resourceId: resource.id,
                title: resource.title
              });
              return tab ? onOpen(tab) : false;
            }}
          />
        ) : null
      )}
    </>
  );
}

export function WorkspaceResourceView({
  tab,
  onTitle,
  onAsk
}: {
  tab: WorkspaceResourceTab;
  onTitle: (title: string) => void;
  onAsk?: (text: string) => void;
}) {
  useInterfaceLanguage();
  const provider = workspaceResourcePolicy(tab.provider);
  const visible = useWorkspaceTabVisible();
  const { fontSize, resolvedThemeMode, themePackageId, customThemeColor } = useAppSitePreferences();
  return provider ? (
    <Suspense fallback={<ContentState layout="fill" busy title={interfaceCopy('正在加载…')} />}>
      <provider.View
        id={tab.resourceId}
        visible={visible}
        fontSize={fontSize}
        resolvedThemeMode={resolvedThemeMode}
        themePackageId={themePackageId}
        customThemeColor={customThemeColor}
        onTitle={onTitle}
        {...(onAsk ? { onAsk } : {})}
      />
    </Suspense>
  ) : (
    <StatusNotice as="p" tone="warning">
      {interfaceCopy('此资源的插件当前不可用。')}
    </StatusNotice>
  );
}
