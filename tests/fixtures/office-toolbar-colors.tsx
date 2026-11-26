import { setupI18n } from '../../src/client/shared/i18n';
import { createRoot } from 'react-dom/client';
import { theme } from 'antd';
import { ComponentsProvider, Button } from '../../src/client/components/basic';
import { createComponentThemeStyle } from '../../src/client/components/basic/themeStyle';
import { themePackagePalette } from '../../src/client/shared/theme';
import { OfficeWordColorTool } from '../../packages/plugins/src/modules/office/client/OfficeWordColorTools';
import { OfficeWordUnderlineMenu } from '../../packages/plugins/src/modules/office/client/OfficeWordStyleMenus';

void setupI18n('zh-CN');
const mode = location.search.includes('dark') ? 'dark' : 'light';
const tokens = createComponentThemeStyle(themePackagePalette('deepsea', mode), mode);
for (const [name, value] of Object.entries(tokens))
  document.documentElement.style.setProperty(name, String(value));
createRoot(document.getElementById('root')!).render(
  <ComponentsProvider
    theme={{
      algorithm: mode === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
      cssVar: true
    }}
  >
    <div className="office-word-chrome" style={{ padding: 24 }}>
      <div className="office-word-navigation">
        <OfficeWordUnderlineMenu
          action={<Button>下划线</Button>}
          disabled={false}
          underlined={false}
          onSingle={() => {}}
        />
        <OfficeWordColorTool kind="shading" onChange={() => {}} />
        <OfficeWordColorTool kind="text" onChange={() => {}} />
      </div>
    </div>
  </ComponentsProvider>
);
