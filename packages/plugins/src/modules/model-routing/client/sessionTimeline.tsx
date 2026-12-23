import { sessionModelRouteSchema } from '@keeco/contracts';
import { record } from '@keeco/shared/pluginUI/callValues';
import type { TimelinePresentation } from '@keeco/shared/pluginUI/timelinePresentation';
import { ModelRoutingDecisionRow } from './ModelRoutingDecisionRow';

export const modelRoutingTimeline = {
  event: {
    type: 'model.routing.applied',
    View({ item }) {
      const route = sessionModelRouteSchema.safeParse(record(item.payload)?.modelRoute);
      return route.success ? <ModelRoutingDecisionRow route={route.data} /> : null;
    }
  }
} satisfies TimelinePresentation;
