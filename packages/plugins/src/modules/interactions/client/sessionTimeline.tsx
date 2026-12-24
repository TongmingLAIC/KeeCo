import type { TimelinePresentation } from '@keeco/shared/pluginUI/timelinePresentation';
import IntentSuggestion from './IntentSuggestion';
import { SearchSurface } from './SearchCard';

export const interactionsTimeline = {
  renderSurface(component, index) {
    switch (component.component) {
      case 'intent_suggestion':
        return (
          <IntentSuggestion key={component.suggestionId} suggestionId={component.suggestionId} />
        );
      case 'web_search':
        return <SearchSurface key={index} {...component} />;
    }
  }
} satisfies TimelinePresentation;
