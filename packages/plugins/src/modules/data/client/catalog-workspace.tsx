import { Database, Search, BookOpen } from 'lucide-react';
import { lazy } from 'react';
import type { CatalogWorkspace } from '@keeco/shared/pluginUI/catalogWorkspaces';
import {
  SessionEntry,
  WorkspaceLink
} from '@keeco/components/advanced/market/PluginSessionWorkspace';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

const path = '/market/data';
export default {
  path,
  Page: lazy(() => import('./DataWorkspace')),
  detail({ pkg, management }) {
    if (pkg.packageKey !== '@keeco/plugins/data' || management) return;
    return {
      overview: {
        summary: copy('用原文、表格和实体关系回答数据问题。'),
        featureLinks: [
          path + '?view=sources&panel=ingest',
          path + '?view=calculation',
          path + '?view=citations'
        ],
        highlights: [
          {
            key: 'ingest',
            title: copy('接入资料'),
            summary: copy('导入文档、表格或关系数据，按集合管理。'),
            icon: Database
          },
          {
            key: 'table',
            title: copy('查询与计算'),
            summary: copy('使用只读 SQL 汇总表格，沿实体关系查找记录。'),
            icon: Search
          },
          {
            key: 'read',
            title: copy('核对出处'),
            summary: copy('查看回答引用的原文和版本，追溯数据来源。'),
            icon: BookOpen
          }
        ]
      },
      primaryAction: <WorkspaceLink to={path}>{copy('打开织数')}</WorkspaceLink>,
      accounts: (
        <SessionEntry
          title={copy('数据集合')}
          subtitle={copy('仅查询你有权使用的集合和已接入的资料。')}
          action={copy('管理资料')}
          to={path + '?view=sources'}
        />
      )
    };
  }
} satisfies CatalogWorkspace;
