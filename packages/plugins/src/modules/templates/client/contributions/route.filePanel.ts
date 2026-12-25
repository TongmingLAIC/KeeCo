import { ChartPie, FileText, Layers, LayoutGrid, UserRound, UsersRound } from 'lucide-react';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { FilePanel } from '@keeco/shared/pluginUI/resourceNavigation';
import templatesProjection from '../../web-ui';

export default {
  order: 30,
  value: [
    {
      key: 'templates',
      label: '模板',
      icon: LayoutGrid,
      directoryTab: true,
      navigationParam: 'templateScene',
      navigationGroups: [
        {
          label: '内置模板',
          items: [
            { label: '全部模板', icon: spectrumIcons.template },
            { label: '工作汇报', icon: Layers, scene: 'report' },
            { label: '项目协作', icon: UsersRound, scene: 'project' },
            { label: '经营分析', icon: ChartPie, scene: 'business' },
            { label: '行政办公', icon: FileText, scene: 'admin' }
          ]
        },
        { label: '个人空间', items: [{ label: '我的模板', icon: UserRound, scene: 'personal' }] }
      ],
      pluginKey: templatesProjection.key,
      acceptsDraftSources: true
    }
  ]
} satisfies Contribution<FilePanel[]>;
