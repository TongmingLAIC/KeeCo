import type { ComponentType } from 'react';
import type { HumanInputResult } from '@keeco/shared/api';

export interface MessageContentProps {
  content: string;
  hideAskHumanHelp?: boolean | undefined;
  hideSuggestions?: boolean | undefined;
  keepHumanHelpUntilResolved?: boolean;
  onHumanHelpSubmit?: ((answer: string) => void) | undefined;
  onSuggestionSelect?: ((text: string) => void) | undefined;
  onHumanHelpResult?: ((answer: string, result: HumanInputResult) => void) | undefined;
}
type CollectedInput = { title: string; items: Array<{ label: string; value: string }> };
export interface SessionMessages {
  AgentMessageContent: ComponentType<MessageContentProps>;
  AskHumanHelpCollectedCard: ComponentType<CollectedInput>;
  messageContainsAskHumanHelp(content: string): boolean;
  stripSuggestions(content: string): string;
  parseAskHumanHelpReply(content: string): CollectedInput | undefined;
  collectedHumanInputResult(prompt: string, result?: HumanInputResult): CollectedInput | undefined;
}
