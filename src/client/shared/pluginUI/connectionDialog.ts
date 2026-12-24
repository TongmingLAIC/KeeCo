import type { AuthMethodId, ConnectionIndexView } from '@keeco/contracts';
import type { ReactNode } from 'react';
import type { reserveAuthorizationWindow } from '../authorizationWindow';
export type OAuthRegistration = {
  help: string;
  label: string;
  url: string;
  redirectUri: string;
  renderUnavailable?: (register?: () => void) => ReactNode;
};

export type ConnectionDialogProps = {
  open: boolean;
  onClose(): void;
  providerId: string;
  providerTitle?: string;
  requestedScopes: string[];
  includeGrantedScopes?: boolean;
  scopeTitles?: Readonly<Record<string, string>>;
  /** 显式选择的提供方应用；应用切换时旧尝试作废，不串到新应用。 */
  appId?: string | null;
  /** Explicitly selected method; omission preserves server-side default selection. */
  authMethod?: AuthMethodId;
  allowedAuthMethods?: readonly AuthMethodId[];
  /** 重新授权绑定的既有连接（不是新建连接）。 */
  connectionId?: string | null;
  /** 授权完成后前端返回的位置（§6 returnTo）；设置页与插件详情按入口填。 */
  returnToKind?: 'settings' | 'session' | 'plugin-detail';
  onConnected?: (connection: ConnectionIndexView) => void;
  /** Embed the same authorization lifecycle inside an existing form dialog. */
  contentOnly?: boolean;
  /** Retain the in-memory draft only while switching panels in the same dialog. */
  preserveDraftOnClose?: boolean;
  onBusyChange?: (busy: boolean) => void;
  fieldHints?: Readonly<
    Record<
      string,
      {
        label?: string;
        placeholder?: string;
        help?: ReactNode;
        link?: ReactNode;
        fixedValue?: string;
        stripSpaces?: boolean;
      }
    >
  >;
  registration?: OAuthRegistration;
  /** Product authorization entries use configured apps without exposing developer setup. */
  allowAppSetup?: boolean;
  /** A provider with browser registration can complete setup without exposing credentials. */
  onAppMissing?: () => void;
  /** Open the provider page once, retaining a manual link for blocked popups. */
  autoOpenAuthorization?: boolean;
  authorizationWindow?: ReturnType<typeof reserveAuthorizationWindow> | null;
  renderBrowserAlternative?: (url: string) => ReactNode;
  renderBrowserStep?: (url: string | null, userCode?: string, check?: () => void) => ReactNode;
  renderBrowserFailure?:
    ((message: string, retry: () => void, busy: boolean) => ReactNode) | undefined;
};
