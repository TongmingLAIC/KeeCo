import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button, Typography } from '@keeco/components/basic';
import type {
  ResolvedExperienceSurface,
  UnifiedWorkspaceRuntimeState
} from '@keeco/shared/sandbox/experience';
import { ContentState } from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced';
import { WorkspaceAuthorizedStream } from './WorkspaceAuthorizedStream';
import { WorkspaceEmbeddedFrame } from './WorkspaceEmbeddedFrame';

const { Paragraph, Text } = Typography;

type WorkspaceSurfaceBodyProps = {
  surface: ResolvedExperienceSurface;
  unifiedState: UnifiedWorkspaceRuntimeState;
  stableUrl: string;
  embeddedUrl: string;
  desiredRunning: boolean;
  onActivity: () => void | Promise<unknown>;
  onRetry: () => void;
};

/** Renders the existing closed ExperienceSpec presentation contracts. */
export function WorkspaceSurfaceBody({
  surface,
  unifiedState,
  stableUrl,
  embeddedUrl,
  desiredRunning,
  onActivity,
  onRetry
}: WorkspaceSurfaceBodyProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const frame = (
    <WorkspaceEmbeddedFrame
      title={surface.title}
      serviceName={surface.serviceName}
      stableUrl={stableUrl}
      embeddedUrl={embeddedUrl}
      presentation={surface.presentation}
      onActivity={onActivity}
    />
  );

  switch (surface.presentation) {
    case 'chat_panel':
      return frame;
    case 'api_contract':
      return (
        <ProPageContainer workspace>
          <Paragraph>
            <Text strong>{interfaceCopy('API 表面')}</Text>
          </Paragraph>
          <Paragraph>
            ServiceRoute <Text code>{surface.serviceName}</Text>
          </Paragraph>
          <Paragraph>
            {interfaceCopy('服务相对路径 ')}
            <Text code>{surface.servicePath}</Text>
          </Paragraph>
          <Paragraph type="secondary">
            {interfaceCopy('统一状态 ')}
            {unifiedState}
          </Paragraph>
          <Paragraph type="secondary">
            {interfaceCopy('授权目标 ')}
            <Text code>{embeddedUrl}</Text>
          </Paragraph>
          <Button onClick={onRetry}>{interfaceCopy('刷新')}</Button>
        </ProPageContainer>
      );
    case 'terminal_session':
    case 'logs_stream':
      return (
        <WorkspaceAuthorizedStream
          title={surface.title}
          surface={surface}
          launchTargetUrl={stableUrl}
          desiredRunning={desiredRunning}
          onActivity={onActivity}
          onRetry={onRetry}
        />
      );
    case 'files_browser':
    case 'metrics_panel':
    case 'embedded_frame':
      return frame;
    case 'top_level_frame':
      return (
        <ProPageContainer workspace>
          <ContentState
            layout="fill"
            title={surface.title}
            description={interfaceCopy('此页面需要在独立窗口中打开。')}
            actions={
              <Button type="text" href={embeddedUrl} target="_blank" rel="noreferrer">
                {interfaceCopy('在新窗口打开')}
              </Button>
            }
          />
        </ProPageContainer>
      );
    default:
      return (
        <ContentState
          layout="fill"
          tone="warning"
          title={interfaceCopy('当前页面暂不支持')}
          description={interfaceCopy('请联系发布者更新这个智能体的页面配置。')}
        />
      );
  }
}
