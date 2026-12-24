import { ScanLine, Network, Sparkles } from 'lucide-react';
import { lazy } from 'react';
import type { CatalogWorkspace } from '@keeco/shared/pluginUI/catalogWorkspaces';
import {
  SessionEntry,
  WorkspaceLink
} from '@keeco/components/advanced/market/PluginSessionWorkspace';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

const path = '/market/appweave';
export default {
  path,
  Page: lazy(() => import('./AppWeaveWorkspace')),
  detail({ pkg, management }) {
    const generated = 'generatedBy' in pkg && pkg.generatedBy === 'AppWeave';
    if ((pkg.packageKey !== '@keeco/plugins/appweave' && !generated) || management) return;
    const installed = path + '?view=installed&generated=' + encodeURIComponent(pkg.packageKey);
    return {
      ...(!generated && {
        overview: {
          summary: copy('从业务系统提取实体关系，生成可复用的技能。'),
          featureLinks: [path + '?view=record', path + '?view=mapping', path + '?view=delivery'],
          highlights: [
            {
              key: 'capture',
              title: copy('采集证据'),
              summary: copy('录制网站操作，或只读地探查数据库结构。'),
              icon: ScanLine
            },
            {
              key: 'model',
              title: copy('建立映射'),
              summary: copy('提取业务实体，把字段映射到真实数据表。'),
              icon: Network
            },
            {
              key: 'deliver',
              title: copy('生成技能'),
              summary: copy('基于确认过的模型生成技能，核对查询结果。'),
              icon: Sparkles
            }
          ]
        }
      }),
      primaryAction: (
        <WorkspaceLink to={generated ? installed : path}>
          {copy(generated ? '核对网站授权' : '打开织语')}
        </WorkspaceLink>
      ),
      accounts: (
        <SessionEntry
          title={copy(generated ? '网站标签页' : '网站与数据库')}
          subtitle={copy(
            generated
              ? '安装后需要重新核对当前会话的网站授权。'
              : '授权当前标签页，或选择只读数据连接。'
          )}
          action={copy(generated ? '核对网站' : '选择来源')}
          to={generated ? installed + '&panel=website' : path + '?panel=sources'}
        />
      )
    };
  }
} satisfies CatalogWorkspace;
