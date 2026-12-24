import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import {
  savedText as text,
  type WorkspaceTabContribution
} from '@keeco/shared/pluginUI/workspaceTabs';
import { Globe, Monitor } from 'lucide-react';
import { parseBrowserUrl } from '@keeco/shared/browserAddress';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { InteractionTab } from '../session/useInteractionTabs';
declare module '@keeco/shared/pluginUI/workspaceTabs' {
  interface WorkspaceToolTypes {
    browser: true;
    computer: true;
  }
}
export default {
  value: {
    kinds: ['browser', 'computer', 'interaction-resource'],
    tools: [
      {
        kind: 'browser',
        get title() {
          return interfaceCopy('浏览器');
        },
        menuLabel: '打开浏览器',
        multiple: true
      },
      { kind: 'computer', title: 'Computer Use', menuLabel: '电脑操作' }
    ],
    descriptor(value) {
      const { key, title, kind } = value;
      if (kind === 'browser' || kind === 'computer') return { kind, key, title };
      if (
        kind === 'interaction-resource' &&
        text(value.resourceId) &&
        ['browser', 'computer'].includes(String(value.resourceKind))
      )
        return {
          key: `interaction:${value.resourceId}`,
          title,
          kind,
          resourceId: value.resourceId,
          resourceKind: value.resourceKind as 'browser' | 'computer',
          ...(value.resourceKind === 'computer' && value.desktop === true
            ? { desktop: true as const }
            : {}),
          ...(value.resourceKind === 'browser' && text(value.url) && /^https?:\/\//i.test(value.url)
            ? { url: value.url }
            : {})
        };
    },
    updateLocation(tab, url) {
      if (tab.kind !== 'interaction-resource' || (url !== '' && !/^https?:\/\//i.test(url))) return;
      const page = tab as InteractionTab;
      if (page.resourceKind === 'browser') return { ...page, url };
    },
    present(tab, peers) {
      if (tab.kind !== 'interaction-resource') {
        const source = tab.kind === 'browser' ? '浏览器' : '电脑操作';
        const label = [
          source,
          interfaceCopy(source, {}, 'zh-CN'),
          interfaceCopy(source, {}, 'en-US'),
          ...(tab.kind === 'computer' ? ['Computer Use'] : [])
        ].includes(tab.title)
          ? interfaceCopy(source)
          : tab.title;
        return { label, icon: tab.kind === 'browser' ? Globe : Monitor, replaceable: true };
      }
      const { resourceKind, url } = tab as InteractionTab;
      const browser = resourceKind === 'browser';
      const similar = peers.filter((other) => other.kind === tab.kind && other.title === tab.title);
      const label =
        similar.length > 1
          ? `${tab.title} · ${similar.findIndex((other) => other.key === tab.key) + 1}`
          : tab.title;
      return {
        label,
        icon: browser ? Globe : Monitor,
        site: browser && url && /^https?:\/\//i.test(url) ? parseBrowserUrl(url) : null,
        handlesLoadFailure: browser,
        replaceable: browser
      };
    }
  }
} satisfies Contribution<WorkspaceTabContribution>;
