import { useId, useMemo } from 'react';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import type { HomePanelOwner } from '@keeco/client-ui';
import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { homePanelScope, useHomePanels, type HomePanel } from '@keeco/shared/pluginUI/homePanels';
import { favoriteOwnsPanel, type HomeFavorite } from '@keeco/shared/systemAppearance/homeFavorites';
import { useHomeDisplayMode } from '@keeco/shared/systemAppearance/homeDisplayMode';

/** Favorited plugin panels, in that order, each in the shared home frame. */
export function HomePanels({
  favorites,
  subjectId,
  active = true
}: {
  favorites: readonly HomeFavorite[];
  subjectId: string | undefined;
  active?: boolean;
}) {
  useInterfaceLanguage();
  const [mode] = useHomeDisplayMode(subjectId);
  const owner = useMemo<HomePanelOwner>(
    () => ({ scopeKey: homePanelScope(subjectId), active }),
    [subjectId, active]
  );
  const offered = useHomePanels(owner);
  const chosen = [
    ...new Set(
      favorites.flatMap((favorite) => offered.filter((panel) => favoriteOwnsPanel(favorite, panel)))
    )
  ];
  if (!chosen.length) return null;
  return (
    <div className={`home-panels home-panels-${mode}`}>
      {chosen.map((panel) => (
        <HomePanelSlot key={panel.id} panel={panel} owner={owner} />
      ))}
    </div>
  );
}

function HomePanelSlot({ panel, owner }: { panel: HomePanel; owner: HomePanelOwner }) {
  const heading = useId();
  return (
    <section className="home-panel" aria-labelledby={heading} data-home-panel={panel.id}>
      <header className="home-panel-header">
        <h2 id={heading}>{panel.title}</h2>
      </header>
      <div className="home-panel-body">
        <SlotOutlet name="home.panel" owner={owner} entryId={panel.id} />
      </div>
    </section>
  );
}
