import { createElement, lazy } from 'react';
import { GitHubLogo } from '@keeco/shared/assets/logos/vendors';
import type { ServiceAuthorization } from '@keeco/shared/pluginUI/connections';

export default {
  value: {
    providerId: 'github',
    title: 'GitHub',
    icon: createElement(GitHubLogo),
    autoOpenAuthorization: true,
    Authorization: lazy(async () => ({
      default: (await import('@keeco/shared/pluginUI/repositoryViews')).RepositoryAuthorization
    }))
  } satisfies ServiceAuthorization
};
