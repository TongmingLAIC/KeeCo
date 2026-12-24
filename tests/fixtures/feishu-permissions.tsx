import '../../src/client/components/basic/reset.css';
import '../../src/client/app/workspace/CapabilityTheme.css';
import '../../src/client/app/pages/capabilities/CapabilityDetail.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { feishuCatalogDetail } from '@keeco/plugins/feishu/client/catalogDetail';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { appSiteStyle, appThemePalette } from '../../src/client/app/siteConfig';
import { ComponentsProvider } from '../../src/client/components/basic/ComponentsProvider';
import { PluginConnectionOverview } from '../../src/client/components/advanced/market/PluginAccountRow';
import { AuthContext, type AuthContextValue } from '../../src/client/shared/auth/AuthContext';
import { setupI18n } from '../../src/client/shared/i18n';
import { resolveAppearanceFontStack } from '../../src/client/shared/appearanceTypography';
import type { CatalogDetailContext } from '../../src/client/shared/pluginUI/catalogDetail';

const actor: AuthContextValue = {
  user: {
    kind: 'account',
    id: 'member',
    accountId: 'owner',
    tenantId: 'tenant',
    name: '',
    email: '',
    roles: []
  },
  status: 'authenticated',
  login: async () => {
    throw Error('Unexpected login');
  },
  activateLogin: async () => {
    throw Error('Unexpected login');
  },
  completeExternalLogin: async () => undefined,
  refreshUser: async () => null,
  logout: () => undefined
};

setupI18n('zh-CN');
for (const [name, value] of Object.entries(appSiteStyle))
  document.documentElement.style.setProperty(name, String(value));
const { pkg, enabledId } = window as Window & Pick<CatalogDetailContext, 'pkg' | 'enabledId'>;
const desktop = matchMedia('(min-width: 768px)').matches;
const detail = feishuCatalogDetail({
  pkg,
  serverIds: [],
  matchingIds: [],
  installed: true,
  active: true,
  enabledId,
  management: false,
  localOwner: false,
  manageAccounts: false,
  busy: false,
  onInstall() {},
  onManage() {},
  hostAccountConnection: null,
  renderCapabilities: () => null
});

createRoot(document.getElementById('root')!).render(
  <ComponentsProvider
    theme={{
      token: {
        motion: false,
        colorPrimary: appThemePalette.primary,
        fontFamily: resolveAppearanceFontStack()
      }
    }}
  >
    <AuthContext.Provider value={actor}>
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <main
            className="capabilities-workspace"
            data-category="plugins"
            style={{ margin: '24px auto', maxWidth: 880 }}
          >
            <div className="plugin-record" data-overview={desktop || undefined}>
              <PluginConnectionOverview.Provider
                value={
                  desktop
                    ? {
                        scope: '飞书账号',
                        permission: '按需授权'
                      }
                    : null
                }
              >
                {detail?.accounts}
              </PluginConnectionOverview.Provider>
            </div>
          </main>
        </QueryClientProvider>
      </MemoryRouter>
    </AuthContext.Provider>
  </ComponentsProvider>
);
