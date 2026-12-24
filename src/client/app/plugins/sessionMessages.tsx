import type { MessageContentProps, SessionMessages } from '@keeco/shared/pluginUI/sessionMessages';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';

export const sessionMessages = optionalContribution<SessionMessages>(
  'session.messages',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.messages.ts',
    { eager: true, import: 'default' }
  )
);

export function MessageContent(props: MessageContentProps) {
  const Renderer = sessionMessages?.AgentMessageContent;
  return Renderer ? <Renderer {...props} /> : props.content;
}

export function visibleReply(content: string) {
  return sessionMessages?.stripSuggestions(content) ?? content;
}
