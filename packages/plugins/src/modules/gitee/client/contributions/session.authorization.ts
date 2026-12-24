import { createElement, lazy } from 'react';
import { giteeLogoUrl } from '@keeco/shared/assets/logos';
import type { ServiceAuthorization } from '@keeco/shared/pluginUI/connections';

export default {
  value: {
    providerId: 'gitee',
    title: 'Gitee',
    icon: createElement('img', { src: giteeLogoUrl, alt: '' }),
    Authorization: lazy(async () => ({
      default: (await import('@keeco/shared/pluginUI/repositoryViews')).RepositoryAuthorization
    }))
  } satisfies ServiceAuthorization
};
