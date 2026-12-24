import { ScanLine, Workflow, Puzzle, ClipboardCheck, Search, SquarePen } from 'lucide-react';
import { lazy } from 'react';
import type { CatalogWorkspace } from '@keeco/shared/pluginUI/catalogWorkspaces';
import {
  SessionEntry,
  WorkspaceLink
} from '@keeco/components/advanced/market/PluginSessionWorkspace';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

const path = '/market/klein';
export default {
  path,
  Page: lazy(() => import('./KleinWorkspace')),
  detail({ pkg, management, installed }) {
    const generated = 'generatedBy' in pkg && pkg.generatedBy === 'Klein';
    if ((pkg.packageKey !== '@keeco/plugins/klein' && !generated) || management) return;
    const project = generated ? '?generated=' + encodeURIComponent(pkg.packageKey) : '';
    const workflow =
      generated && pkg.publicActions?.length === 1 && pkg.publicActions[0]?.id === 'run_workflow';
    return {
      ...(workflow && {
        overview: {
          workflow: {
            steps: [
              {
                title: copy('核对网站'),
                description: copy('在已授权的标签页中核对网站和当前页面。'),
                icon: Search
              },
              {
                title: copy('提供任务信息'),
                description: copy('在会话中说明任务，按提示补充所需内容。'),
                icon: SquarePen
              },
              {
                title: copy('确认并交还'),
                description: copy('如需接管，在原网页核对操作后交还标签页。'),
                icon: ClipboardCheck
              },
              {
                title: copy('核对结果'),
                description: copy('查看执行回执，核对状态和需要复查的内容。'),
                icon: Search
              }
            ],
            example: {
              title: copy('按当前页面执行任务'),
              description: copy('请先核对当前网页，需要填写或提交时让我接管，完成后把结果告诉我。')
            },
            about: copy(
              '由灵玑拓镜根据网站任务生成。启用后，在会话中选择插件并关联网站标签页。需要登录或确认时，可切回原网页接管。'
            )
          }
        }
      }),
      ...(!generated && {
        overview: {
          summary: copy('把重复的网站操作编排成可安装的插件。'),
          featureLinks: [path + '?panel=sources', path + '?view=graph', path + '?view=compile'],
          highlights: [
            {
              key: 'capture',
              title: copy('采集页面'),
              summary: copy('在当前标签页读取页面结构、源码和接口证据。'),
              icon: ScanLine,
              operations: ['klein.inspect', 'klein.observe']
            },
            {
              key: 'validate',
              title: copy('校验任务图'),
              summary: copy('按操作顺序串联步骤，检查条件和输入。'),
              icon: Workflow,
              operations: ['klein.draft', 'klein.validate', 'klein.rehearse']
            },
            {
              key: 'compile',
              title: copy('编译插件'),
              summary: copy('将校验后的任务图编译为可安装的插件。'),
              icon: Puzzle,
              operations: ['klein.compile', 'klein.install']
            }
          ]
        }
      }),
      primaryAction: (
        <WorkspaceLink to={path + project + (generated ? '&view=installed' : '')}>
          {copy(generated ? '选择网站并使用' : '打开拓镜')}
        </WorkspaceLink>
      ),
      accounts: (
        <SessionEntry
          {...(workflow && { websiteScope: copy(installed ? '按需授权' : '需授权') })}
          title={copy('网站标签页')}
          subtitle={copy('只采集你确认的网站和当前标签页。写入前请在原网页确认。')}
          action={copy(generated ? '核对网站' : '授权项目')}
          to={path + project + (generated ? '&view=installed&panel=target' : '?panel=scope')}
        />
      )
    };
  }
} satisfies CatalogWorkspace;
