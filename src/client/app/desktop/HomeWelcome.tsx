import type { ReactNode } from 'react';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useHomeFavorites } from '@keeco/shared/systemAppearance/homeFavorites';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { HomePanels } from './HomePanels';
import './HomeWelcome.css';

export function HomeWelcome({
  active = true,
  composer
}: {
  active?: boolean;
  composer?: ReactNode;
}) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const subjectId = authSubjectId(user);
  const [favorites] = useHomeFavorites(subjectId);
  const historyPending = useSharedSessionLayout()?.historyPending;
  return (
    <div className="home-welcome" data-inline-composer={composer ? true : undefined}>
      <div className="home-welcome-content">
        <div className="home-welcome-compose">
          <h1>{interfaceCopy('一念起尘埃，众念筑经纬')}</h1>
          {composer}
        </div>
        {favorites.length > 0 && (
          <ContentLoadingIsolation quiet={!active || !!historyPending}>
            <HomePanels favorites={favorites} subjectId={subjectId} active={active} />
          </ContentLoadingIsolation>
        )}
      </div>
    </div>
  );
}
