import { IconButton } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Star } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { applicationCatalog, type ApplicationId } from '../../shared/applications/catalog';
import {
  homeFavoriteRecord,
  replaceHomeFavorite,
  toggleHomeFavorite,
  useHomeFavorites
} from '../../shared/systemAppearance/homeFavorites';
import './PluginHomeFavorite.css';

/** Pins a capability plugin onto the home. The same control removes it. */
export function PluginHomeFavoriteButton({
  packageKey,
  name,
  hostKey,
  icon,
  installationIds = []
}: {
  packageKey: string;
  name: string;
  hostKey?: string | undefined;
  icon?: string | undefined;
  installationIds?: readonly string[] | undefined;
}) {
  const { user } = useAuth();
  const subjectId = authSubjectId(user);
  const [favorites] = useHomeFavorites(subjectId);
  const [error, setError] = useState(false);
  const installationKey = installationIds.join('\0');
  const applicationId =
    hostKey && hostKey in applicationCatalog ? (hostKey as ApplicationId) : undefined;
  const draft = useMemo(
    () =>
      homeFavoriteRecord({
        packageKey,
        name,
        href: `/market/plugins?plugin=${encodeURIComponent(packageKey)}`,
        ...(hostKey ? { hostKey } : {}),
        ...(icon ? { icon } : {}),
        ...(applicationId ? { applicationId } : {}),
        installationIds: installationKey ? installationKey.split('\0') : []
      }),
    [applicationId, hostKey, icon, installationKey, name, packageKey]
  );
  const saved = favorites.find((item) => item.packageKey === packageKey);
  const savedKey = JSON.stringify(saved ?? null);
  const draftKey = JSON.stringify(draft);
  const failed = useRef('');
  useEffect(() => {
    if (!saved || !draft || savedKey === draftKey) {
      failed.current = '';
      return;
    }
    if (failed.current === draftKey) return;
    try {
      replaceHomeFavorite(draft, subjectId);
      setError(false);
    } catch {
      failed.current = draftKey;
      setError(true);
    }
  }, [draft, draftKey, saved, savedKey, subjectId]);
  const pressed = !!saved;
  return (
    <>
      <IconButton
        label={interfaceCopy(pressed ? '取消收藏{{v0}}' : '收藏{{v0}}', { v0: name })}
        icon={<Star size={18} fill={pressed ? 'currentColor' : 'none'} />}
        aria-pressed={pressed}
        disabled={!draft}
        onClick={() => {
          if (!draft) return;
          try {
            toggleHomeFavorite(draft, subjectId);
            setError(false);
          } catch {
            setError(true);
          }
        }}
      />
      {error && (
        <StatusNotice as="span" tone="error" className="plugin-home-favorite-error">
          {interfaceCopy('收藏保存失败，请重试。')}
        </StatusNotice>
      )}
    </>
  );
}
