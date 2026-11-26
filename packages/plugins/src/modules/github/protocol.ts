import type { RepositoryHostingProtocol } from '@keeco/repository-hosting';
export const githubRepositoryProtocol = {
  authorization: {
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    scope: 'read:user repo',
    pkce: true,
    summary: '读取个人资料，读写公开和私有仓库。'
  },
  id: 'github',
  title: 'GitHub',
  origin: 'https://api.github.com',
  prefix: '',
  web: 'https://github.com',
  headers: {
    'user-agent': 'KeeCo',
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28'
  },
  readScopes: ['repo'],
  ownerField: 'owner',
  tagCommit: 'object',
  linkPagination: true,
  pullPath: 'pull',
  pagedPullFiles: true,
  pullFileLimit: 3000
} as const satisfies RepositoryHostingProtocol;
