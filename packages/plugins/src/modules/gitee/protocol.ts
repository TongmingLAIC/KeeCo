import type { RepositoryHostingProtocol } from '@keeco/repository-hosting';
export const giteeRepositoryProtocol = {
  authorization: {
    authorize: 'https://gitee.com/oauth/authorize',
    token: 'https://gitee.com/oauth/token',
    scope: 'user_info projects',
    pkce: false,
    summary: '读取个人资料，查看、创建和更新项目。'
  },
  id: 'gitee',
  title: 'Gitee',
  origin: 'https://gitee.com',
  prefix: '/api/v5',
  web: 'https://gitee.com',
  headers: {
    'user-agent': 'KeeCo',
    accept: 'application/json'
  },
  readScopes: ['projects'],
  ownerField: 'namespace',
  tagCommit: 'string',
  linkPagination: false,
  pullPath: 'pulls',
  pagedPullFiles: false,
  pullFileLimit: 300
} as const satisfies RepositoryHostingProtocol;
