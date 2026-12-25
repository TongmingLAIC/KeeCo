import type { TimelinePresentation } from '@keeco/shared/pluginUI/timelinePresentation';
import { DiagramBlock } from './AgentMessageContent';
import { isDiagramFenceLanguage } from './mermaidDiagram';
import { remarkLineBreakTags } from './remarkLineBreakTags';

export const messageTimeline = {
  remarkPlugins: [remarkLineBreakTags],
  renderCode(language, text) {
    if (isDiagramFenceLanguage(language))
      return (
        <div className="agent-message-content">
          <DiagramBlock code={text.replace(/\n$/, '')} language={language} />
        </div>
      );
  }
} satisfies TimelinePresentation;
