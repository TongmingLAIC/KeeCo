import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 50,
  value: {
    module: 'project-files',
    definitions: [
      {
        id: 'project.capability.verify',
        title: '检查能力项目',
        description:
          '检查当前项目的声明和代码，或在隔离进程里离线回放用例。不联网、不安装、不发布。',
        domain: '命令',
        delegated: false
      },
      {
        id: 'project.capability.run',
        title: '试用项目能力',
        description: '在隔离进程里运行当前会话已启用的项目操作，只能访问你允许的网站。',
        domain: '命令',
        delegated: false
      },
      {
        id: 'project.process.run',
        title: '执行项目命令',
        description: '在任务绑定的项目环境中执行命令，遵守项目沙箱限制。',
        domain: '命令',
        delegated: false
      },
      {
        id: 'project.environment.prepare',
        title: '准备项目依赖',
        description:
          '按项目锁文件从公共 npm registry 下载并校验依赖包；不执行安装脚本，不上传项目源码。',
        domain: '命令',
        delegated: false
      }
    ]
  } as const satisfies ToolPermissionContribution
};
