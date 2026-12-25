import { Navigate, useParams, useSearchParams } from 'react-router-dom';
import { automationConversationPath, automationTemplateById } from './automationTemplates';

export default function LegacyAutomationConversationRedirect() {
  const { '*': routeSuffix } = useParams<'*'>();
  const [params] = useSearchParams();
  const [routeKind, routeValue] = routeSuffix?.split('/') ?? [];
  const cid =
    (routeKind === 'session' ? routeValue?.trim() : undefined) || params.get('cid')?.trim();
  const template = routeKind === 'template' ? automationTemplateById(routeValue) : undefined;
  return (
    <Navigate
      to={automationConversationPath() + (cid ? '&' + new URLSearchParams({ cid }) : '')}
      replace
      state={template ? { initialPrompt: template.prompt } : undefined}
    />
  );
}
