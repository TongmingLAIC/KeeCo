import { lazy, type ComponentProps } from 'react';
import { BookOpenCheck } from 'lucide-react';
import { Navigate, useHref, useLinkClickHandler, useSearchParams } from 'react-router-dom';
import type { InstalledSkillEntry } from '@keeco/contracts';
import type { CatalogWorkspace } from '@keeco/plugins/catalog/client';
import { Button, ContentState } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useInstalledSkillCatalog } from '@keeco/shared/api/installedSkillCatalog';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';

const pluginKey = 'work-methods';
const path = '/market/methods';
export const details = capabilityHref(
  new URLSearchParams(),
  { plugin: pluginKey },
  '/market/plugins'
);
const Library = lazy(() => import('./index'));
const Team = lazy(() =>
  import('./TeamMethods').then(({ TeamWorkspace }) => ({ default: TeamWorkspace }))
);

function available(entries: InstalledSkillEntry[], installationId?: string) {
  return entries.flatMap(({ source, origin, state, invocation, versions }) =>
    origin === 'builtin' &&
    source.kind === 'standard' &&
    source.packageKey === pluginKey &&
    (!installationId || source.installationId === installationId) &&
    (state === 'active' || state === 'partially_active') &&
    invocation?.user === true &&
    invocation.model === false &&
    !!versions[0]?.selections.length
      ? [source.slug]
      : []
  );
}

function usePublication() {
  return useInstalledSkillCatalog(true, {
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always'
  });
}

function Launch({ installationId }: { installationId: string }) {
  useInterfaceLanguage();
  const catalog = usePublication();
  const href = useHref(path);
  const open = useLinkClickHandler(path);
  if (catalog.isError || catalog.data?.unavailable.includes('standard'))
    return (
      <StatusNotice
        tone="warning"
        actions={<Button onClick={() => void catalog.refetch()}>{copy('重试')}</Button>}
      >
        {copy('插件状态读取失败')}
      </StatusNotice>
    );
  if (
    !catalog.isSuccess ||
    !catalog.isFetchedAfterMount ||
    !available(catalog.data.data, installationId).length
  )
    return null;
  return (
    <Button href={href} onClick={open} icon={<BookOpenCheck size={16} />} type="primary">
      {copy('打开工作方法库')}
    </Button>
  );
}

function Page({ Header }: ComponentProps<CatalogWorkspace['Page']>) {
  useInterfaceLanguage();
  const [params] = useSearchParams();
  const catalog = usePublication();
  if (catalog.isPending || (!catalog.isFetchedAfterMount && !catalog.isError))
    return <ContentState layout="fill" busy title={copy('正在读取插件状态')} />;
  if (catalog.isError || catalog.data.unavailable.includes('standard'))
    return (
      <ContentState
        layout="fill"
        title={copy('插件状态读取失败')}
        actions={<Button onClick={() => void catalog.refetch()}>{copy('重试')}</Button>}
      />
    );
  const skills = available(catalog.data.data);
  if (!skills.length) return <Navigate replace to={details} />;
  if (params.get('section') === 'team') return <Team />;
  return <Library Header={Header} skills={skills} />;
}

export default {
  path,
  Page,
  detail({ pkg, active, enabledId, management }) {
    if (pkg.packageKey !== pluginKey || !active || !enabledId || management) return;
    return {
      leadingSections: [{ key: pluginKey, children: <Launch installationId={enabledId} /> }]
    };
  }
} satisfies CatalogWorkspace;
