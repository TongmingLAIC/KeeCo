# iOS 无线局域网

本人在插件页运行 `wifiNetwork.status` 时，应用只检查系统是否有可用的 Wi-Fi 路径。超时返回未知，不读取网络名称，也不申请定位。路径可用无法证明网络能访问互联网。

## 可选的临时加入功能

需要主应用的签名同时包含 [Hotspot Configuration](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.networking.hotspotconfiguration) 和 [Access Wi-Fi Information](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.networking.wifi-info)。普通配置、独立验收和模拟器不提供加入入口。

在 `apps/mobile/ios/App` 准备好应用资源后，使用设备 SDK 检查可选配置。

```sh
xcodebuild -project App.xcodeproj -scheme App -configuration Debug \
  -destination 'generic/platform=iOS' -derivedDataPath "$(mktemp -d)/DerivedData" \
  -disableAutomaticPackageResolution -skipPackageUpdates \
  CODE_SIGNING_ALLOWED=NO KEECO_APP_ENTITLEMENTS=WiFi/App.entitlements build
```

可安装构建需要相应的主应用和扩展开发描述文件。去掉 `CODE_SIGNING_ALLOWED=NO`，保留 `KEECO_APP_ENTITLEMENTS=WiFi/App.entitlements`。用 `codesign --verify --deep --strict` 验签，并用 `codesign -d --entitlements :-` 核对主应用的 `com.apple.developer.networking.HotspotConfiguration` 和 `com.apple.developer.networking.wifi-info` 均为真。应用的声明由签名配置生成，不要单独修改 Info.plist 的标记。

## 本人确认与结果

- `wifiNetwork.join` 只接受空参数。本人在原生页面输入完整网络名称和密码。仅接受 1 至 32 个 UTF-8 字节的名称及 8 至 63 个可打印 ASCII 字符的个人网络密码。不能使用开放网络、WEP、企业凭证或网络名称前缀。
- 只请求 [joinOnce](https://developer.apple.com/documentation/networkextension/nehotspotconfiguration/joinonce)。应用进入后台超过 15 秒、设备休眠、应用退出或系统切换网络时，iOS 会清除临时配置。系统仍掌握最终决定。取消或更换账号可阻止尚未提交的请求。已经交给系统的配置无法凭取消回执断定是否生效。
- [系统受理配置](<https://developer.apple.com/documentation/networkextension/nehotspotconfigurationmanager/apply(_:completionhandler:)>) 后，仅在 [当前网络](<https://developer.apple.com/documentation/networkextension/nehotspotnetwork/fetchcurrent(completionhandler:)>) 为个人网络且名称字节完全一致时返回 `verified`。无法核实则返回 `submitted`。系统报告已连接同名网络时返回 `alreadyAssociated`。加入回执不含名称、密码或设备地址。
- 单独的 `wifi.read` 需要本人另行批准。仅限具备 Wi-Fi 信息资格、已有精确定位授权且系统提供名称时返回网络名称。不会读取临时加入页面的输入。

在独立 iOS 模拟器的 `NativeTests` 配置下，可运行 `AppTests/KeeWiFiTests` 和 `AppTests/KeeNativeBridgeIntegrationTests/testPhoneWiFiPluginUsesStatusWithoutLocationOrJoin`。前者使用合成系统回调，后者通过实际插件界面安装并查询状态。它们不对真实网络发起加入请求。
