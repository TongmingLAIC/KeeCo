import { useEffect, useState } from 'react';
import type { AuthMethodId } from '@keeco/contracts';
import { Alert, Button, PrimaryActionButton, Skeleton } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ProviderAppSelectionDialog, type OAuthRegistration } from './ProviderAppSelectionDialog';
import {
  listConnectionProviders,
  listProviderApps,
  type ProviderAppView,
  type ProviderCatalogEntry
} from './connectionAttempt';

/** Reload the current actor's directory; never treat a failed read as an empty list. */
export function ProviderAppRecovery({
  providerId,
  requestedScopes,
  allowedAuthMethods,
  allowRegistration,
  registration,
  isCurrent,
  onClose,
  onConnect
}: {
  providerId: string;
  requestedScopes: readonly string[];
  allowRegistration: boolean;
  registration?: OAuthRegistration;
  allowedAuthMethods?: readonly AuthMethodId[];
  isCurrent(): boolean;
  onClose(): void;
  onConnect(appId: string, authMethod: AuthMethodId, requestedScopes: string[]): void;
}) {
  const [reload, setReload] = useState(0);
  const [state, setState] = useState<{
    provider?: ProviderCatalogEntry;
    apps: ProviderAppView[];
    loading: boolean;
    error?: string;
  }>({ apps: [], loading: true });
  useEffect(() => {
    let live = true;
    setState({ apps: [], loading: true });
    void Promise.all([listConnectionProviders(), listProviderApps()])
      .then(([catalog, directory]) => {
        if (!live || !isCurrent()) return;
        const provider = catalog.providers.find((entry) => entry.providerId === providerId);
        if (!provider) {
          setState({ apps: [], loading: false, error: interfaceCopy('此服务暂不可用') });
          return;
        }
        setState({
          provider,
          apps: directory.apps.filter((app) => app.providerId === providerId),
          loading: false
        });
      })
      .catch((error: unknown) => {
        if (live && isCurrent())
          setState({
            apps: [],
            loading: false,
            error: error instanceof Error ? error.message : interfaceCopy('应用目录加载失败。')
          });
      });
    return () => {
      live = false;
    };
  }, [providerId, reload, isCurrent]);
  if (state.provider)
    return (
      <ProviderAppSelectionDialog
        {...(allowedAuthMethods && { allowedAuthMethods })}
        allowRegistration={allowRegistration}
        registration={registration}
        contentOnly
        open
        onClose={onClose}
        provider={state.provider}
        apps={state.apps}
        appsLoading={false}
        requestedScopes={requestedScopes.filter(
          (scope) =>
            !state.provider!.manifest.authorizationScopes?.includes(scope) ||
            state.provider!.connectors.some((connector) =>
              connector.operations.some((operation) => operation.requiredScopes.includes(scope))
            )
        )}
        onConnect={(appId, method, scopes) => {
          if (isCurrent()) onConnect(appId, method, scopes);
        }}
      />
    );
  return (
    <div className="generic-connection-dialog">
      {state.loading ? <Skeleton active /> : <Alert type="error" title={state.error} />}
      <div className="keeco-decision-actions">
        <Button className="keeco-decision-cancel" onClick={onClose}>
          {interfaceCopy('取消')}
        </Button>
        {!state.loading && (
          <PrimaryActionButton onClick={() => setReload((value) => value + 1)}>
            {interfaceCopy('重试')}
          </PrimaryActionButton>
        )}
      </div>
    </div>
  );
}
