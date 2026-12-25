import { lazy, type ReactNode } from 'react';
import { Navigate, type RouteObject } from 'react-router-dom';
import { RequireAnyPermission } from '@keeco/components/advanced/auth/RequireAnyPermission';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { BrandLoading } from '@keeco/components/basic/BrandLoading';
import { useAuth } from '@keeco/shared/auth/core';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { AgentDebugConversationContext } from '@keeco/shared/pluginUI/agentDebug';
import { AccountConnectionControls } from '@keeco/shared/pluginUI/catalogDetail';
import {
  EmbeddedSessionContext,
  type EmbeddedSessionRenderer
} from '@keeco/shared/pluginUI/embeddedSession';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import type { PluginPageRoute, RouteLoader } from '@keeco/shared/pluginUI/routes';
import {
  sessionLayoutRoute,
  sessionPageRoute,
  workspacePage
} from '../session/preloadSessionRoute';

const SessionLayout = sessionLayoutRoute.Component;
const SessionPage = sessionPageRoute.Component;
const DebugConversation = lazy(() => import('./SessionAgentDebugConversation'));
export function DebugConversationProvider({ children }: { children: ReactNode }) {
  return (
    <AgentDebugConversationContext.Provider value={DebugConversation}>
      {children}
    </AgentDebugConversationContext.Provider>
  );
}

export const ResourcesCenter = lazy(() =>
  import('../workspace/ResourcesCenter').then((m) => ({ default: m.ResourcesCenter }))
);
const CatalogWorkspace = lazy(() =>
  import('../workspace/CapabilitiesWorkspace').then((module) => ({
    default: module.CapabilitiesWorkspace
  }))
);
const ConnectionControls = lazy(() =>
  import('../pages/ProfileUnifiedConnection').then((module) => ({
    default: module.ProfileUnifiedConnection
  }))
);
const renderSession: EmbeddedSessionRenderer = (id, conversation) => (
  <SessionPage sessionId={id} embeddedConversation={conversation} />
);

function CatalogEditor({ section, children }: { section: string; children: ReactNode }) {
  const mobile = useMobileForm();
  if (mobile) return children;
  // Only the authoring contributions declare an editor section; anything else
  // is a contract violation rather than a silent plain render.
  if (section !== 'agents' && section !== 'workflows')
    throw new Error('Invalid catalog editor: ' + section);
  return <CatalogWorkspace editor={section}>{children}</CatalogWorkspace>;
}

function AccountPage({ title, children }: { title: string; children: ReactNode }) {
  useInterfaceLanguage();
  const { status } = useAuth();
  if (status === 'loading') return <BrandLoading label={interfaceCopy('正在验证登录状态')} />;
  if (status === 'unauthenticated')
    return (
      <GuestAccessEmpty description={interfaceCopy(title)} hint={interfaceCopy('登录后查看')} />
    );
  return children;
}

function pageElement(load: RouteLoader, preload = false) {
  if (preload) {
    const { Component, loader } = workspacePage(load);
    return { element: <Component />, loader };
  }
  const Page = lazy(load);
  return { element: <Page /> };
}

export function pluginPageRoute(page: PluginPageRoute): RouteObject {
  const protectedPage = !!page.requireAnyPermission || !!page.accountTitle;
  const source =
    'redirect' in page
      ? { element: <Navigate to={page.redirect} replace /> }
      : pageElement(page.load, page.preload && !protectedPage);
  let element: ReactNode = source.element;
  let nested = false;
  if ('load' in page) {
    element = (
      <DebugConversationProvider>
        <AccountConnectionControls.Provider value={<ConnectionControls />}>
          {element}
        </AccountConnectionControls.Provider>
      </DebugConversationProvider>
    );
    if (page.catalogEditor)
      element = <CatalogEditor section={page.catalogEditor}>{element}</CatalogEditor>;
    nested = page.layout === 'session';
  }
  const content = element;
  if (nested)
    element = (
      <EmbeddedSessionContext.Provider value={renderSession}>
        <SessionLayout />
      </EmbeddedSessionContext.Provider>
    );
  if (page.resources) element = <ResourcesCenter>{element}</ResourcesCenter>;
  if (page.requireAnyPermission)
    element = (
      <RequireAnyPermission perms={[...page.requireAnyPermission]}>{element}</RequireAnyPermission>
    );
  if (page.accountTitle) element = <AccountPage title={page.accountTitle}>{element}</AccountPage>;
  return nested
    ? { element, children: [{ index: true, ...source, element: content }] }
    : { ...source, element };
}
