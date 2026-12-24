import { Alert, Button, Drawer, IconButton } from '@keeco/components/basic';
import { type ExecutionPluginCatalogItemView } from '@keeco/shared/api';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PluginProductDetail, executionItemToDisplay } from '../plugins/catalog';
import { ArrowLeft, Check, ExternalLink, Plug } from 'lucide-react';
import { type ComponentProps, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { catalogCommand } from '../plugins/catalog/catalogCommands';
import './CollaborationPluginModal.css';
import {
  pluginAvailabilityLabel,
  pluginConfigurationLabel,
  pluginConfigurationNeedsAttention,
  pluginSupportsConfiguration
} from './pluginConfigurationPresentation';

export function PluginDetailDrawer({
  plugin,
  onClose
}: {
  plugin?: ExecutionPluginCatalogItemView | null;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  return (
    <Drawer
      className="plugin-detail-drawer"
      open={Boolean(plugin)}
      onClose={onClose}
      overlaySize="standard"
      destroyOnHidden
      title={interfaceCopy('插件详情')}
    >
      {plugin ? <PluginDetailPanel plugin={plugin} onClose={onClose} /> : null}
    </Drawer>
  );
}

export function PluginDetailPanel({
  plugin,
  onClose,
  executionRecord = false
}: {
  plugin: ExecutionPluginCatalogItemView;
  onClose: () => void;
  executionRecord?: boolean;
}) {
  useInterfaceLanguage();
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    back.current?.focus();
  }, [plugin.id]);
  const document = executionItemToDisplay(plugin);
  const canTryCommand =
    !executionRecord &&
    plugin.selectable &&
    plugin.availability === 'ready' &&
    Boolean(catalogCommand(document.product));
  const hasConfiguration = pluginSupportsConfiguration(plugin);
  const Detail = canTryCommand ? SessionCommandDetail : PluginProductDetail;

  return (
    <section
      className="plugin-detail-panel"
      aria-label={interfaceCopy('{{v0}} · 插件详情', { v0: plugin.name })}
    >
      <div className="plugin-detail-panel__navigation">
        <IconButton
          ref={back}
          label={interfaceCopy('返回插件目录')}
          icon={<ArrowLeft size={18} />}
          onClick={onClose}
        />
      </div>
      <Detail document={document} documentationFiles={plugin.documentationFiles}>
        {(!canTryCommand || hasConfiguration) && (
          <div className="plugin-detail-settings">
            {!executionRecord && pluginAvailabilityLabel(plugin) ? (
              <Alert
                type="warning"
                showIcon
                title={pluginAvailabilityLabel(plugin)}
                description={interfaceCopy('请检查插件的启用状态和访问权限。')}
              />
            ) : null}
            {executionRecord ? (
              <div className="plugin-detail-ready">
                <h3>{interfaceCopy('本轮装载的能力')}</h3>
                <Button variant="outlined" onClick={onClose}>
                  {interfaceCopy('返回本轮记录')}
                </Button>
              </div>
            ) : hasConfiguration ? (
              <Alert
                showIcon
                type={pluginConfigurationNeedsAttention(plugin) ? 'warning' : 'info'}
                title={interfaceCopy('配置状态')}
                description={interfaceCopy(pluginConfigurationLabel(plugin) ?? '已配置')}
                action={
                  <Button
                    variant="outlined"
                    href="/market/plugins?view=installed"
                    icon={<ExternalLink size={14} />}
                  >
                    {interfaceCopy('已安装插件')}
                  </Button>
                }
              />
            ) : (
              <div className="plugin-detail-ready">
                <span>
                  <Check size={24} aria-hidden />
                </span>
                <h3>{interfaceCopy('无需额外配置')}</h3>
                <p>
                  {plugin.selectable
                    ? interfaceCopy('返回目录，将此插件添加到当前会话即可使用。')
                    : interfaceCopy('插件目前不可添加，请等待服务就绪。')}
                </p>
                <Button variant="outlined" onClick={onClose} icon={<Plug size={15} aria-hidden />}>
                  {interfaceCopy('返回目录')}
                </Button>
              </div>
            )}
          </div>
        )}
      </Detail>
    </section>
  );
}

function SessionCommandDetail(props: ComponentProps<typeof PluginProductDetail>) {
  const navigate = useNavigate();
  const command = catalogCommand(props.document.product)!.command;
  return (
    <PluginProductDetail
      {...props}
      onTry={(prompt) =>
        navigate('/session', {
          state: { launchPrompt: [command, prompt].filter(Boolean).join(' ') }
        })
      }
    />
  );
}
