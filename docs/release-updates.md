# 发布客户端更新

如需预设企业登录站点，在仓库外准备打包用的 `config.yaml`。填写不带末尾斜杠的 HTTPS 站点根地址，可选填 1 至 80 个字符的单行显示名称。

```yaml
personal:
  defaultEnterpriseOrigin: https://company.example.com
  defaultEnterpriseName: 示例企业
```

执行 `desktop:package`、Android Gradle 或 iOS 归档命令时，用 `KEECO_CLIENT_CONFIG` 指向该文件的绝对路径。每个环境单独构建和分发，未指定文件的包不预设站点。桌面端仅在首次生成配置时写入地址和名称。用户仍须登录并确认授权。

在发布机上挂载公开 HTTPS 站点的 `/downloads/` 目录。目录须支持同一文件系统内的硬链接、相对符号链接和原子重命名，且只允许发布账号写入。站点应跟随目录内的链接，禁止列目录和直接访问隐藏路径，禁用频道 JSON 缓存，为版本文件启用 Range。跨域部署时对清单允许 Web 应用的来源。

将计划和密钥保存在下载目录和版本库之外。示例中的 `origin` 应与安装包配置一致。只保留本次发布的平台和架构，未列出的目标会沿用已有版本。各平台可用自己的 `notes` 覆盖公共更新说明。`notes` 和 `acceptance` 都会公开，后者请填写实际验收结果。

```json
{
  "schemaVersion": 1,
  "origin": "https://downloads.example.com",
  "channel": "stable",
  "notes": "修复大文件下载中断后无法重试的问题。",
  "desktop": {
    "version": "1.2.3",
    "targets": [
      {
        "platform": "darwin",
        "arch": "arm64",
        "directory": "/build/mac-arm64",
        "pkg": true,
        "acceptance": "已验证安装和启动"
      },
      {
        "platform": "win32",
        "arch": "x64",
        "directory": "/build/win-x64",
        "acceptance": "已验证安装和启动"
      },
      {
        "platform": "linux",
        "arch": "x64",
        "format": "AppImage",
        "directory": "/build/linux-x64",
        "acceptance": "已验证启动"
      }
    ]
  },
  "android": { "apk": "/build/production.apk" },
  "macos": {
    "buildInfo": "/build/mac-store/build-info.json",
    "url": "https://apps.apple.com/app/id123456788"
  },
  "ios": {
    "buildInfo": "/build/ios/build-info.json",
    "url": "https://apps.apple.com/app/id123456789"
  }
}
```

```sh
npm run release:updates -- --downloads /mnt/downloads --plan /private/plan.json --verify-origin
```

- **桌面端** 使用构建输出目录。`pkg: true` 额外发布同名直发 PKG，安装后的升级与 DMG 共用渠道。Linux 的 `AppImage` 和 `deb` 各占一个目标。预发布版本使用 `beta` 频道。
- **Mac 商店版** 使用 `--distribution mas` 生成的 `build-info.json` 和 Apple 链接。Mac TestFlight 构建时设置 `KEECO_UPDATE_CHANNEL=beta`。发布后客户端从 `/downloads/desktop/channels/<channel>/macos.json` 检查版本和构建号。商店 PKG 只交付给 Apple。
- **桌面签名更新** 在命令末尾加 `--private-key /private/ed25519.pem`。对本次每个 macOS 和 Windows 目标完成[安装更新验收](../apps/desktop/README.md#app-downloads-and-updates-2026-10-20)后填写 `"updateAccepted": true`。提供对应的构建器 YAML、ZIP 或 EXE 及 blockmap。已有签名频道再次发布时须使用同一密钥。
- **Android** 按[正式发布要求](../apps/mobile/README.md#android-production-releases)准备工具与签名。官网 `downloadPublisher` 要指向计划中的同一 HTTPS 来源并启用 Android。命令执行 APK 暂存和签名检查，切换 `stable` 后核对线上清单、APK、校验和与菜单二维码。验收通过后才能公告。APK 需按附件提供，类型为 `application/vnd.android.package-archive`。
- **iOS** 使用 [iOS 打包命令](../apps/mobile/README.md#ipad-and-testflight-packaging) 从归档读取版本、构建号和更新来源并生成 `build-info.json`。在 Apple 确认版本可用后填写商店链接，`beta` 使用 TestFlight 邀请链接。已有归档可用 `"version": "1.2.3", "build": 42` 代替 `buildInfo`，点分构建号写成字符串。发布命令只同步公开版本信息。

命令先写入校验过的不可变文件，再一次切换同频道的桌面和移动清单。`--verify-origin` 会在切换前验证线上文件的 Range 响应和总长度，切换后逐个比对公开清单。首次运行会把原有频道 JSON 转为指向快照的相对符号链接。清单比对或 Android 线上验收失败会恢复整批清单，保留已写入的版本文件。排除故障后可用同一批文件重试。若进程异常中止，先确认没有其他发布进程并检查线上清单和验收状态，再移除残留的 `.keeco-publish-lock` 目录。

每次发布会同步写入 `/downloads/desktop/channels/<channel>/history.json`，供「设置 → 版本与帮助 → 版本历史与下载」使用。历史从首次生成该文件开始记录，按发布时间倒序保留最多 50 条，总大小不超过 128 KiB。商店链接指向当前上架版本。

未内置更新通道的老版本需要手动安装一次新版。直接分发的桌面包默认内置手动安装通道。要让用户下载后确认重启安装，构建时须提供 `--signed --update-config`，发布时使用该配置中公钥对应的签名密钥。

## GitHub Release 自动同步

1. 在受保护的发布机上配置专用自托管 runner，添加 `keeco-release` 标签，只允许受信任的发布工作流使用。准备 `client-updates` 环境和发布依赖。Android 正式发布机还需要 macOS、Android SDK Build Tools、Swift 和 Playwright Chromium。
2. 在环境变量配置中将 `KEECO_DOWNLOADS_ROOT` 指向挂载目录，`KEECO_RELEASE_PLANS` 指向本机计划目录。签名更新另设 `KEECO_RELEASE_KEY_FILE`。各值均为绝对路径，私钥留在发布机。把仓库变量 `KEECO_RELEASE_SYNC` 设为 `enabled` 后启用同步。
3. 在发布前准备好计划文件及其引用的构建产物。标签 `v1.2.3` 对应计划目录下的 `v1.2.3.json`。预发布使用 `v1.2.3-beta.1` 等带预发布标识的版本和 `beta` 频道，iOS 的版本仍为 `1.2.3`。计划省略 `notes` 时会取 GitHub Release 正文的前 2000 个字符。
4. 在 GitHub 草稿中上传本次计划的全部安装包，使用命令生成的公开文件名，确认版本、附件和 Apple 上架状态后再发布。发布事件会对比计划和 GitHub 的版本、频道、文件名、大小与 SHA-256，验证线上文件并同步清单。缺少摘要、缺包、多包或内容不一致都会阻止同步。可在修复发布机配置后重跑工作流。清单回滚只影响下载站，GitHub Release 仍公开可见。
