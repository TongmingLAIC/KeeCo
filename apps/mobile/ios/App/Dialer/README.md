# iPhone 蜂窝拨号

需要 iOS 26 或更高版本的 iPhone、Apple 批准的 `com.apple.developer.dialing-app` 资格及包含该资格的签名。Apple 要求测试默认拨号角色时开发者账号在欧盟注册，测试设备位于欧盟。详见 [Apple 默认拨号应用说明](https://developer.apple.com/documentation/livecommunicationkit/preparing-your-app-to-be-the-default-dialer-app) 和 [签名资格](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.dialing-app)。

## 构建和核验

在 `apps/mobile/ios/App` 按现有流程准备可信载体和 UI 后，可用 Xcode 26 的设备 SDK 做一次无签名编译检查。

```sh
xcodebuild -project App.xcodeproj -scheme App -configuration Debug \
  -destination 'generic/platform=iOS' -derivedDataPath "$(mktemp -d)/DerivedData" \
  -disableAutomaticPackageResolution -skipPackageUpdates \
  CODE_SIGNING_ALLOWED=NO KEECO_APP_ENTITLEMENTS=Dialer/App.entitlements build
```

此检查无法生成可安装的拨号应用。获得资格后，用正式应用及扩展所需的本地描述文件，去掉 `CODE_SIGNING_ALLOWED=NO`，保留 `KEECO_APP_ENTITLEMENTS=Dialer/App.entitlements`。安装前用 `codesign --verify --deep --strict` 检查最终包，并用 `codesign -d --entitlements :-` 检查主程序签名确实包含拨号资格。不要单独改写 Info.plist 中由签名配置生成的标记。

常规配置、独立验收包和模拟器都不提供此能力。可在独立模拟器的 `NativeTests` 配置下运行 `AppTests/KeeDialerTests`。测试使用合成线路、号码和历史记录，不调用蜂窝服务、不更改默认应用。

## 操作边界

- 由本人在插件页打开 [系统默认应用设置](https://developer.apple.com/documentation/uikit/uiapplication/opendefaultapplicationssettingsurlstring)。打开设置或看到线路都不能证明已成为默认应用。
- 只有启用插件且个人会话有效时，长按主屏图标才提供“蜂窝拨号”。冷启动等待同一会话恢复，最长 30 秒。此入口只能打开固定页面，不接受外部号码或拨号指令。
- 普通外拨号码允许 7 至 15 位数字和可选的前导加号。本人核对号码与线路后再次检查会话和所选线路，交给 LiveCommunicationKit。未设为默认应用时，系统可能再次请求确认。系统受理后仅返回 `opened`，无法据此确定接通。紧急号码请使用系统电话。
- 最近通话需单独确认。查询范围限于成为默认拨号应用后系统提供的近 30 天记录，按时间倒序最多显示 50 条。只有单个可识别的电话号码才显示号码。不会标记已读。失去授权时按系统查询结果处理。
- 本功能不接管 VoIP 或运营商短信。运营商信息另需 [TelephonyMessagingKit 的默认运营商信息资格和后台接收能力](https://developer.apple.com/documentation/telephonymessagingkit/creating-a-carrier-messaging-app)。
