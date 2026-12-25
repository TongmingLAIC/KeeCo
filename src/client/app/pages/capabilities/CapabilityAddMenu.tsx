import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ChevronDown,
  Download,
  FolderInput,
  Globe,
  Network,
  Pencil,
  Plus,
  ScanSearch,
  Store,
  Terminal,
  type LucideIcon
} from 'lucide-react';
import { Button, Modal } from '@keeco/components/basic';
import { useAuth } from '@keeco/shared/auth';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { defaultThemePackageId } from '@keeco/shared/theme';
import { useAppSitePreferences } from '../../sitePreferences';
import { hasPermission } from '@keeco/shared/auth/rbac';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { marketAgentEditorHref } from '@keeco/shared/menu/marketRoutes';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import type { CatalogCategory } from '../../workspace/capabilitySections';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { useProtocolAgents } from '@keeco/shared/api/protocolAgents';
import { CapabilityChoiceMenu, type CapabilityChoice } from './CapabilityChoiceMenu';
import { AgentProtocolDialog } from './ProtocolAgents';
import chevron from './plugin-add/chevron.svg';
import close from './plugin-add/close.svg';
import fileText from './plugin-add/file-text.svg';
import puzzle from './plugin-add/puzzle.svg';
import linkee from './plugin-add/linkee.svg';
import './plugin-add/PluginAdd.css';

type AgentProtocol = 'A2A' | 'ACP';
type Directory = ReturnType<typeof useProtocolAgents>;
function menuItem(
  key: string,
  label: string,
  Icon: LucideIcon | string,
  note: string,
  onClick?: () => void
): CapabilityChoice {
  return {
    key,
    label: copy(label),
    icon:
      typeof Icon === 'string' ? (
        <img src={Icon} alt="" className={Icon === linkee ? 'plugin-add-linkee' : undefined} />
      ) : (
        <Icon size={16} aria-hidden />
      ),
    note: copy(note),
    onClick
  };
}

const SessionSkillInstall = optionalContribution<
  import('react').ComponentType<{
    start: 'search';
    additionalSource: import('react').ReactNode;
    scope: string;
    onClose: () => void;
  }>
>(
  'catalog.skillInstall',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.skillInstall.ts',
    { eager: true, import: 'default' }
  )
);
export function CapabilityAddMenu({
  category,
  busy,
  canImport,
  directory,
  onAgentAdded,
  onImport,
  onMarket,
  onMcpConnect,
  externalDialogOpen,
  onDiscover,
  onDiscoverSkills,
  communityAction
}: {
  category: CatalogCategory;
  busy: boolean;
  canImport: boolean;
  directory: Directory;
  externalDialogOpen: boolean;
  onAgentAdded(): void;
  onImport(): void;
  onMarket(): void;
  onMcpConnect(): void;
  onDiscover?: () => void;
  onDiscoverSkills?: () => void;
  communityAction?: { label: string; run: () => void };
}) {
  const { user } = useAuth();
  const mobile = useMobileForm();
  const { themePackageId } = useAppSitePreferences();
  const pluginPicker = !mobile && category === 'plugins';
  const navigate = useNavigate();
  // The editor's back arrow returns to the page whose add menu opened it.
  const origin = marketDetailOrigin(useLocation());
  const [dialog, setDialog] = useState<AgentProtocol | 'skill-import' | null>(null);
  const [choosing, setChoosing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnToMenu = useRef(false);
  const isOpen = !!dialog || externalDialogOpen;
  useLayoutEffect(() => {
    if (isOpen || !returnToMenu.current) return;
    returnToMenu.current = false;
    const frame = window.requestAnimationFrame(() =>
      trigger.current?.focus({ preventScroll: true })
    );
    return () => window.cancelAnimationFrame(frame);
  }, [isOpen]);
  function launch(open: () => void) {
    trigger.current?.focus({ preventScroll: true });
    returnToMenu.current = true;
    open();
  }
  const localImport = canImport
    ? menuItem(
        'import',
        '本地导入',
        pluginPicker ? fileText : FolderInput,
        category === 'skills' ? '选择技能文件' : '选择插件目录',
        () => launch(onImport)
      )
    : null;
  const community = communityAction
    ? menuItem(
        'community',
        communityAction.label,
        pluginPicker ? linkee : Globe,
        '连接灵玑社区',
        communityAction.run
      )
    : null;
  let items: (CapabilityChoice | null)[];
  switch (category) {
    case 'agents': {
      const canEdit =
        hasPermission(user?.roles ?? [], 'agent.manage') &&
        !user?.unavailableFeatures?.includes('agentCatalog');
      items = [
        canEdit
          ? menuItem('manual', '手工创建', Pencil, '配置角色和能力', () =>
              navigate(marketAgentEditorHref(), { state: origin })
            )
          : null,
        menuItem(
          'a2a',
          'A2A 接入',
          Network,
          '使用 Agent Card',
          directory.supported ? () => launch(() => setDialog('A2A')) : undefined
        ),
        menuItem(
          'acp',
          'ACP 接入',
          Terminal,
          '本机启动命令',
          directory.supported ? () => launch(() => setDialog('ACP')) : undefined
        ),
        community
      ];
      break;
    }
    case 'skills':
      items = [
        localImport,
        SessionSkillInstall
          ? menuItem('external', '外部导入', Download, '从外部来源导入', () =>
              launch(() => setDialog('skill-import'))
            )
          : null,
        onDiscoverSkills
          ? menuItem(
              'discover-skills',
              '发现技能',
              ScanSearch,
              onDiscover ? '扫描本机目录' : '技能市场',
              onDiscoverSkills
            )
          : null,
        community
      ];
      break;
    case 'plugins':
      items = [
        localImport,
        canImport
          ? menuItem(
              'market',
              'DSH 插件市场',
              pluginPicker ? puzzle : Store,
              '浏览可用插件',
              onMarket
            )
          : null,
        community
      ];
      break;
    case 'mcp':
      items = [
        canImport
          ? menuItem('mcp-json', '导入配置', FolderInput, '粘贴 MCP JSON', () =>
              launch(onMcpConnect)
            )
          : null,
        onDiscover
          ? menuItem('discover', '从本机客户端发现', ScanSearch, '读取已配置的服务', onDiscover)
          : null
      ];
      break;
  }
  const choices = items.filter((item) => item !== null);
  if (!choices.length) return null;
  const primary = choices.find(
    (item) =>
      item.key === 'manual' ||
      item.key === 'mcp-json' ||
      (category === 'plugins' && item.key === 'import')
  );
  function choose(item: CapabilityChoice) {
    if (!item.onClick || busy) return;
    setChoosing(false);
    item.onClick();
  }
  const labels = { agents: '添加智能体', plugins: '添加插件', skills: '添加技能', mcp: '添加 MCP' };
  return (
    <>
      <Button
        ref={trigger}
        type="primary"
        presentation={pluginPicker ? 'catalog-primary' : undefined}
        icon={pluginPicker && <Plus size={16} aria-hidden />}
        disabled={busy}
        aria-haspopup="dialog"
        onClick={() => setChoosing(true)}
      >
        {copy(labels[category])}
        {!pluginPicker && <ChevronDown size={14} aria-hidden />}
      </Button>
      {choosing && (
        <Modal
          open
          title={copy(labels[category])}
          overlaySize="picker"
          className="capability-add-picker"
          {...(pluginPicker && {
            rootClassName: 'plugin-add-picker',
            'data-default-theme': themePackageId === defaultThemePackageId || undefined,
            closeIcon: <img src={close} alt="" />,
            classNames: {
              container: 'plugin-add-surface',
              title: 'plugin-add-title',
              footer: 'plugin-add-footer',
              close: 'plugin-add-close'
            }
          })}
          onCancel={() => setChoosing(false)}
          footer={
            <Button
              presentation="catalog-primary"
              type="primary"
              disabled={!!primary && busy}
              onClick={() => (primary ? choose(primary) : setChoosing(false))}
            >
              {primary?.key === 'import' ? copy('选择目录') : (primary?.label ?? copy('关闭'))}
            </Button>
          }
        >
          <CapabilityChoiceMenu
            title={copy(labels[category])}
            trailingIcon={pluginPicker ? <img src={chevron} alt="" /> : undefined}
            busy={busy}
            choices={choices}
            onChoose={choose}
          />
        </Modal>
      )}
      {SessionSkillInstall && dialog === 'skill-import' && (
        <SessionSkillInstall
          start="search"
          additionalSource={
            onDiscover && (
              <Button
                type="link"
                onClick={() => {
                  setDialog(null);
                  onDiscover();
                }}
              >
                {copy('从外部智能体发现')}
              </Button>
            )
          }
          scope={JSON.stringify([authSubjectId(user), user?.tenantId])}
          onClose={() => setDialog(null)}
        />
      )}
      {(dialog === 'ACP' || dialog === 'A2A') && (
        <AgentProtocolDialog
          protocol={dialog}
          directory={directory}
          onAdded={() => {
            setDialog(null);
            onAgentAdded();
          }}
          onClose={() => {
            returnToMenu.current = false;
            setDialog(null);
            setChoosing(true);
          }}
        />
      )}
    </>
  );
}
