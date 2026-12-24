import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type LucideIcon } from 'lucide-react';

export interface ApplicationIdentity {
  name: string;
  description: string;
  icon: LucideIcon;
  href: string;
  mobilePlugin?: true | { requires: string };
}

export interface MobilePluginLaunch {
  hostKey: string;
  application: Pick<ApplicationIdentity, 'name' | 'href'>;
  requires?: string;
}

/** One identity for each application across desktop, web navigation and mobile. */
export const applicationCatalog = {
  kee: {
    name: 'KeeBot',
    get description() {
      return interfaceCopy('打开个人智能体 KeeBot');
    },
    icon: spectrumIcons.agent,
    href: '/kee'
  },
  agenda: {
    mobilePlugin: { requires: 'meetingAgenda' },
    get name() {
      return interfaceCopy('日程');
    },
    description: '',
    icon: spectrumIcons.calendar,
    href: '/session/agenda'
  },
  todos: {
    mobilePlugin: true,
    get name() {
      return interfaceCopy('待办');
    },
    description: '',
    icon: spectrumIcons.task,
    href: '/?homeView=todos'
  },
  whiteboard: {
    get name() {
      return interfaceCopy('白板');
    },
    description: '',
    icon: spectrumIcons.whiteboard,
    href: '/whiteboards'
  },
  desktop: {
    get name() {
      return interfaceCopy('桌面');
    },
    get description() {
      return interfaceCopy('查看应用与最近工作');
    },
    icon: spectrumIcons.home,
    href: '/'
  },
  files: {
    get name() {
      return interfaceCopy('文件（导航）');
    },
    get description() {
      return interfaceCopy('浏览、整理和使用工作资料');
    },
    icon: spectrumIcons.folder,
    href: '/files'
  },
  knowledge: {
    get name() {
      return interfaceCopy('知识');
    },
    get description() {
      return interfaceCopy('整理知识，支持检索与引用');
    },
    icon: spectrumIcons.knowledge,
    href: '/knowledge'
  },
  memory: {
    get name() {
      return interfaceCopy('记忆');
    },
    get description() {
      return interfaceCopy('管理个人偏好与长期记忆');
    },
    icon: spectrumIcons.memory,
    href: '/memory/personal'
  },
  highlights: {
    get name() {
      return interfaceCopy('收藏夹');
    },
    get description() {
      return interfaceCopy('汇总你标记的和系统发现的收藏内容');
    },
    icon: spectrumIcons.favorite,
    href: '/highlights'
  },
  agents: {
    get name() {
      return interfaceCopy('智能体中心');
    },
    get description() {
      return interfaceCopy('发现、创建和使用智能体');
    },
    icon: spectrumIcons.agent,
    href: '/market/agents'
  },
  matters: {
    get name() {
      return interfaceCopy('事项');
    },
    get description() {
      return interfaceCopy('跟进工作目标、进展与成果');
    },
    icon: spectrumIcons.task,
    href: '/matters'
  },
  market: {
    get name() {
      return interfaceCopy('能力');
    },
    get description() {
      return interfaceCopy('发现智能体、模型、插件、技能与工作流');
    },
    icon: spectrumIcons.application,
    href: '/market'
  },
  session: {
    get name() {
      return interfaceCopy('会话');
    },
    get description() {
      return interfaceCopy('通过对话推进工作');
    },
    icon: spectrumIcons.chat,
    href: '/session'
  },
  projects: {
    mobilePlugin: true,
    get name() {
      return interfaceCopy('项目');
    },
    get description() {
      return interfaceCopy('管理项目、会话与记忆');
    },
    icon: spectrumIcons.project,
    href: '/projects'
  },
  automation: {
    get name() {
      return interfaceCopy('自动化任务');
    },
    get description() {
      return interfaceCopy('按计划执行任务并查看运行记录');
    },
    icon: spectrumIcons.calendar,
    href: '/automations'
  },
  conversion: {
    get name() {
      return interfaceCopy('能力转化');
    },
    get description() {
      return interfaceCopy('将已有经验与材料转化为可复用能力');
    },
    icon: spectrumIcons.convert,
    href: '/?purpose=conversion'
  },
  notifications: {
    get name() {
      return interfaceCopy('通知中心');
    },
    get description() {
      return interfaceCopy('查看与你相关的消息与提醒');
    },
    icon: spectrumIcons.notification,
    href: '/notifications'
  },
  settings: {
    get name() {
      return interfaceCopy('系统设置');
    },
    get description() {
      return interfaceCopy('管理外观、任务偏好、语音与应用设置');
    },
    icon: spectrumIcons.settings,
    href: '/settings'
  },
  applications: {
    get name() {
      return interfaceCopy('全部应用');
    },
    get description() {
      return interfaceCopy('浏览全部应用与管理功能');
    },
    icon: spectrumIcons.application,
    href: '/applications'
  },
  search: {
    get name() {
      return interfaceCopy('搜索');
    },
    get description() {
      return interfaceCopy('查找应用与工作资料');
    },
    icon: spectrumIcons.search,
    href: '/'
  },
  profile: {
    get name() {
      return interfaceCopy('个人中心');
    },
    get description() {
      return interfaceCopy('管理个人资料与账号服务');
    },
    icon: spectrumIcons.profile,
    href: '/profile'
  },
  plugins: {
    get name() {
      return interfaceCopy('插件');
    },
    get description() {
      return interfaceCopy('连接工具与外部服务');
    },
    icon: spectrumIcons.plugin,
    href: '/market/plugins'
  },
  skills: {
    get name() {
      return interfaceCopy('技能');
    },
    get description() {
      return interfaceCopy('复用知识与工作方法');
    },
    icon: spectrumIcons.skill,
    href: '/market/skills'
  },
  models: {
    get name() {
      return interfaceCopy('模型');
    },
    get description() {
      return interfaceCopy('选择适合工作的 AI 模型');
    },
    icon: spectrumIcons.model,
    href: '/market/models'
  },
  workflows: {
    get name() {
      return interfaceCopy('工作流');
    },
    get description() {
      return interfaceCopy('编排和执行工作流程');
    },
    icon: spectrumIcons.workflow,
    href: '/market/workflows'
  }
} satisfies Record<string, ApplicationIdentity>;
export type ApplicationId = keyof typeof applicationCatalog;

export function mobilePluginApplication(
  host: string | undefined,
  unavailable: readonly string[] = []
) {
  if (!host || !Object.hasOwn(applicationCatalog, host)) return;
  const app: ApplicationIdentity = applicationCatalog[host as ApplicationId];
  const launch = app.mobilePlugin;
  if (launch && (launch === true || !unavailable.includes(launch.requires))) return app;
}
