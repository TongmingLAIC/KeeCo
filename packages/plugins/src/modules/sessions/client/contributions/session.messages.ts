import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionMessages } from '@keeco/shared/pluginUI/sessionMessages';
import { AgentMessageContent } from '../AgentMessageContent';
import { stripSuggestions } from '../suggestions';
import {
  AskHumanHelpCollectedCard,
  collectedHumanInputResult,
  messageContainsAskHumanHelp,
  parseAskHumanHelpReply
} from '../AskHumanHelpCard';
export default {
  value: {
    AgentMessageContent,
    stripSuggestions,
    AskHumanHelpCollectedCard,
    collectedHumanInputResult,
    messageContainsAskHumanHelp,
    parseAskHumanHelpReply
  }
} satisfies Contribution<SessionMessages>;
