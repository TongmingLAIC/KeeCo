import {
  externalAgentNames,
  externalAgentProviderSchema,
  externalAgentRunCapability
} from '@keeco/contracts';
import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 10,
  value: {
    definitions: [
      {
        id: 'external.registered.run',
        title: '委托已接入的智能体执行任务',
        description: '将本次会话中明确选定的文本任务提交给已登记的 A2A 或 ACP 智能体。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.codex.reconcile',
        title: '核对 Codex 任务状态',
        description: '查询本会话已绑定的外部任务，保留无法确认的结果，不重新执行。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.codex.status',
        title: '检查 Codex 连接',
        description: '检查桌面配置的 Codex 连接状态，不启动任务。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.codex.run',
        title: '委托 Codex 执行任务',
        description:
          '向 Codex 发送任务材料并使用其沙箱；不覆盖其全部本地读取权限，可能产生外部模型费用。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.claude-code.status',
        title: '检查 Claude Code 连接',
        description: '检查桌面 Claude Code 的安装、配置及支持范围，不启动任务。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.claude-code.run',
        title: '委托 Claude Code 执行任务',
        description:
          '发送明确的任务材料，允许独立任务目录内的读取及配置许可的文件编辑；命令执行关闭，可能产生外部模型费用。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.claude-code.reconcile',
        title: '检查 Claude Code 未知任务',
        description: '检查本会话的未知任务记录；不能确认的终态保持未知，不重新执行。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.opencode.status',
        title: '检查 OpenCode 连接',
        description: '检查桌面 OpenCode 安装、模型配置与隔离能力，不启动任务。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.opencode.run',
        title: '委托 OpenCode 执行任务',
        description: '通过 ACP 发送任务材料，在宿主隔离范围内执行；模型请求可能产生费用。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.opencode.reconcile',
        title: '检查 OpenCode 未知任务',
        description: '检查本会话未知任务记录，不把恢复会话当作终态查询，不重新执行。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.zcode.status',
        title: '检查连接 ZCode',
        description: '检查安装、模型配置和宿主隔离能力，不启动任务。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.zcode.run',
        title: '委托执行任务 ZCode',
        description:
          '在独立任务目录处理材料、写文件及修改代码；文件变更由 KeeCo 逐次审批，命令与越界访问不开放。模型请求可能产生费用。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.zcode.reconcile',
        title: '检查未知任务 ZCode',
        description: '只检查本会话未知任务记录，不重新执行。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.workbuddy.status',
        title: '检查连接 WorkBuddy',
        description: '检查安装、模型配置和宿主隔离能力，不启动任务。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.workbuddy.run',
        title: '委托执行任务 WorkBuddy',
        description:
          '通过 A2A 在独立任务目录写文件及修改代码；文件变更由 KeeCo 逐次审批，命令与越界访问不开放。模型请求可能产生费用。',
        domain: '外部智能体',
        delegated: false
      },
      {
        id: 'external.workbuddy.reconcile',
        title: '检查未知任务 WorkBuddy',
        description: '只检查本会话未知任务记录，不重新执行。',
        domain: '外部智能体',
        delegated: false
      }
    ],
    resources: externalAgentProviderSchema.options.map((provider) => ({
      prefix: 'external.' + provider + '.',
      setting: externalAgentRunCapability(provider),
      executor: { key: 'external:' + provider, name: externalAgentNames[provider] }
    }))
  } as const satisfies ToolPermissionContribution
};
