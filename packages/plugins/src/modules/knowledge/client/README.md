# 知识库界面

`contributions/route.pages.ts` 声明知识库工作区入口和资料中心布局，`contributions/route.resourceNavigation.ts` 提供原生端的资料来源导航。

插件通过共享认证与文件权限接口判断可用操作。移动端通过 `useWorkspaceChrome` 使用设备选择器与文件预览，返回首页时由宿主导航守卫确认是否可离开。
