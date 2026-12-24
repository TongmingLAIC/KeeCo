import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type { SessionItemView, SurfaceComponent } from '@keeco/contracts';
import type {
  TimelinePresentation,
  PublicationContext
} from '@keeco/shared/pluginUI/timelinePresentation';

const presentations = discoverContributions<TimelinePresentation>(
  'session.timeline',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.timeline.ts',
    { eager: true, import: 'default' }
  )
);

const actions = uniqueEntries(
  'session.timeline.replyAction',
  presentations.flatMap(({ replyAction }) =>
    replyAction ? [[replyAction.id, replyAction] as const] : []
  )
);
export const replyActions = [...actions.values()];
export const timelineRemarkPlugins = presentations.flatMap((plugin) => plugin.remarkPlugins ?? []);
const events = uniqueEntries(
  'session.timeline.event',
  presentations.flatMap(({ event }) => (event ? [[event.type, event.View] as const] : []))
);
const inputs = uniqueEntries(
  'session.timeline.input',
  presentations.flatMap(({ input }) => (input ? [[input.origin, input] as const] : []))
);
export const timelineEvent = (event: unknown) =>
  typeof event === 'string' ? events.get(event) : undefined;
export const timelineInput = (origin: unknown) =>
  typeof origin === 'string' ? inputs.get(origin) : undefined;
export const timelineAttentionSources = (head?: SessionItemView, reply?: SessionItemView) =>
  presentations.some((plugin) => plugin.attentionSources?.(head, reply));

export function renderLocalNotice(item: SessionItemView, onChanged: () => void) {
  for (const plugin of presentations) {
    const view = plugin.renderNotice?.(item, onChanged);
    if (view) return view;
  }
}

export function renderTimelineCode(language: string, text: string) {
  for (const plugin of presentations) {
    const view = plugin.renderCode?.(language, text);
    if (view) return view;
  }
}

export function renderTimelineSurface(component: SurfaceComponent, index: number) {
  for (const plugin of presentations) {
    const view = plugin.renderSurface?.(component, index);
    if (view) return view;
  }
}

export function timelinePublication(context: PublicationContext) {
  for (const plugin of presentations) {
    const render = plugin.publication?.(context);
    if (render) return render;
  }
}
