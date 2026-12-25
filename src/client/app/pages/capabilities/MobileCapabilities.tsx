import { useState } from 'react';
import { mobileTools, mobileBanners } from '../../plugins/mobileTools';
import type { MobileTool, MobileBanner } from '@keeco/shared/pluginUI/mobileTools';
import { Link } from 'react-router-dom';
import { Button, IconButton, ListItemButton } from '@keeco/components/basic';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { MobileReturnHome } from '@keeco/components/mobile/MobileReturnHome';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { useApplicationDownloads } from '@keeco/shared/host/useApplicationDownloads';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { marketRootPath, marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import agent from '@keeco/shared/assets/mobile/capabilities/catalog/agent.svg';
import plugin from '@keeco/shared/assets/mobile/capabilities/catalog/plugin.svg';
import skill from '@keeco/shared/assets/mobile/capabilities/catalog/skill.svg';
import mcp from '@keeco/shared/assets/mobile/capabilities/catalog/mcp.svg';
import workflow from '@keeco/shared/assets/mobile/capabilities/catalog/workflow.svg';
import model from '@keeco/shared/assets/mobile/capabilities/catalog/model.svg';
import creator from '@keeco/shared/assets/mobile/capabilities/catalog/creator.svg';
import installed from '@keeco/shared/assets/mobile/capabilities/catalog/installed.svg';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import more from '@keeco/shared/assets/mobile/search/more.svg';
import search from '@keeco/shared/assets/mobile/searchHome.svg';
import { ApplicationDownloadDialog } from '../../workspace/WorkspaceApplicationMenu';
import { useMobileCapabilitySections } from '../../workspace/useMobileCapabilitySections';
import { MobileCapabilityBanner } from './MobileCapabilityBanner';
import { MobileWebPluginSheet } from './MobileWebPluginSheet';
import './MobileCapabilities.css';

const marks = {
  agents: agent,
  plugins: plugin,
  skills: skill,
  mcp,
  workflows: workflow,
  models: model,
  creator
};
const settingsState = { settingsReturnTo: marketRootPath };

function Tool({
  tool,
  identity,
  onOpen
}: {
  tool: MobileTool;
  identity: string;
  onOpen: () => void;
}) {
  const { icon, title, Description } = tool;
  const content = (
    <>
      <span>
        <img alt="" src={icon} />
      </span>
      <span>
        <strong>{title()}</strong>
        <small>
          <Description identity={identity} />
        </small>
      </span>
      <img alt="" src={next} />
    </>
  );
  if (tool.Panel)
    return (
      <ListItemButton
        variant="detail"
        className="mobile-capability-tool"
        aria-haspopup="dialog"
        onClick={onOpen}
      >
        {content}
      </ListItemButton>
    );
  return (
    <Link
      className="mobile-capability-tool"
      to={tool.to}
      state={
        tool.returnTo === 'settings'
          ? settingsState
          : tool.returnTo === 'market'
            ? { marketReturnTo: { pathname: marketRootPath } }
            : undefined
      }
    >
      {content}
    </Link>
  );
}

function MobileTools() {
  const { user } = useAuth();
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const [panel, setPanel] = useState<'downloads' | MobileTool>();
  const downloads = useApplicationDownloads(hostCapability('applicationDownloads'));
  const visible = mobileTools.filter(
    (tool) => tool.available?.(user?.unavailableFeatures ?? []) !== false
  );
  const renderGroup = (group: MobileTool['group']) =>
    visible
      .filter((tool) => tool.group === group)
      .map((tool) => (
        <Tool key={tool.id} tool={tool} identity={identity} onOpen={() => setPanel(tool)} />
      ));
  const Panel = panel && panel !== 'downloads' && visible.includes(panel) ? panel.Panel : undefined;
  return (
    <>
      <header>
        <h2>{copy('常用工具')}</h2>
        <Link to="/settings/capabilities/plugins" state={settingsState}>
          {copy('管理插件')}
          <img alt="" src={more} />
        </Link>
      </header>
      <div className="mobile-capability-tools">{renderGroup('common')}</div>
      <header>
        <h2>{copy('更多工具')}</h2>
        {downloads && (
          <Button type="link" inline onClick={() => setPanel('downloads')}>
            {copy('应用程序')}
            <img alt="" src={more} />
          </Button>
        )}
      </header>
      <div className="mobile-capability-tools">{renderGroup('more')}</div>
      {panel === 'downloads' && downloads && (
        <ApplicationDownloadDialog catalog={downloads} onClose={() => setPanel(undefined)} />
      )}
      {Panel && (
        <Panel
          key={identity}
          identity={identity}
          onClose={() => setPanel(undefined)}
          WebPluginSheet={MobileWebPluginSheet}
        />
      )}
    </>
  );
}

function Banner({ banner }: { banner: MobileBanner }) {
  const content = banner.useContent();
  return (
    <MobileCapabilityBanner
      {...content}
      icon={<img className="mobile-capability-sparkles" src={banner.icon} alt="" />}
    />
  );
}

export function MobileCapabilities() {
  const sections = useMobileCapabilitySections();
  const parts = {
    title: (
      <span className="mobile-capabilities-title" data-android={androidPresentation() || undefined}>
        {copy('能力中心')}
      </span>
    ),
    actions: (
      <>
        <IconButton
          htmlType="button"
          label={copy('搜索能力')}
          icon={<img src={search} alt="" />}
          onClick={() =>
            window.dispatchEvent(new CustomEvent('keeco:open-search', { detail: 'capabilities' }))
          }
        />
        <MobileReturnHome />
      </>
    )
  };
  const { hoisted, chrome } = useMobilePageChrome(parts);
  return (
    <div className="mobile-capabilities">
      {hoisted ? chrome : <MobileTopBar {...parts} />}
      <section className="mobile-capability-home" aria-label={copy('能力中心')}>
        {mobileBanners.map(({ owner, value: banner }) =>
          sections.some((section) => section.key === banner.section) ? (
            <Banner key={owner} banner={banner} />
          ) : null
        )}
        <nav className="mobile-capability-categories" aria-label={copy('能力分类')}>
          {Object.entries(marks).map(([key, icon]) => {
            const section = sections.find((item) => item.key === key);
            if (!section) return null;
            return (
              <Link key={key} to={`/market/${key}`}>
                <span>
                  <img src={icon} alt="" />
                </span>
                {copy(section.label)}
              </Link>
            );
          })}
          <Link
            to={marketPluginsPath + '?view=installed'}
            state={{ marketReturnTo: { pathname: marketRootPath } }}
          >
            <span>
              <img src={installed} alt="" />
            </span>
            {copy('已安装')}
          </Link>
        </nav>
        <MobileTools />
      </section>
    </div>
  );
}
