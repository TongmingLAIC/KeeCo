import { Link } from 'react-router-dom';
import { ApplicationGlyph } from '@keeco/components/basic/ApplicationGlyph';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { applicationCatalog } from '../../shared/applications/catalog';
import { useHomeDisplayMode } from '../../shared/systemAppearance/homeDisplayMode';
import {
  favoriteOwnsPanel,
  useHomeFavorites,
  type HomeFavorite
} from '../../shared/systemAppearance/homeFavorites';
import { homePanelScope, useHomePanels } from '../../shared/pluginUI/homePanels';
import { HomePanels } from './HomePanels';
import './HomeWelcome.css';

export function HomeWelcome({ active = true }: { active?: boolean }) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const subjectId = authSubjectId(user);
  const [favorites] = useHomeFavorites(subjectId);
  const [mode] = useHomeDisplayMode(subjectId);
  const offered = useHomePanels({ scopeKey: homePanelScope(subjectId), active });
  const used = new Set<string>();
  const panels: string[] = [];
  const shortcuts: HomeFavorite[] = [];
  for (const favorite of favorites) {
    const owned = offered.filter(
      (panel) => favoriteOwnsPanel(favorite, panel) && !used.has(panel.id)
    );
    if (owned.length) {
      for (const panel of owned) {
        used.add(panel.id);
        panels.push(panel.id);
      }
    } else shortcuts.push(favorite);
  }
  return (
    <div className="home-welcome">
      <h1>{interfaceCopy('今天，想做点什么？')}</h1>
      {shortcuts.length > 0 && (
        <nav
          className={`home-shortcuts home-shortcuts-${mode}`}
          aria-label={interfaceCopy('首页应用')}
        >
          {shortcuts.map((favorite) => (
            <HomeShortcut key={favorite.packageKey} favorite={favorite} />
          ))}
        </nav>
      )}
      <HomePanels selection={panels} subjectId={subjectId} active={active} />
    </div>
  );
}

function HomeShortcut({ favorite }: { favorite: HomeFavorite }) {
  const app = favorite.applicationId ? applicationCatalog[favorite.applicationId] : undefined;
  return (
    <Link to={app?.href ?? favorite.href}>
      {app ? (
        <ApplicationGlyph icon={app.icon} size={24} />
      ) : (
        <CapabilityCatalogMark category="plugins" src={favorite.icon} size={24} />
      )}
      <span>{app?.name ?? favorite.name}</span>
    </Link>
  );
}
