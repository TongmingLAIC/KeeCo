# iPhone 默认运营商信息

此构建需要 [Default Carrier Messaging App](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.carrier-messaging-app) 资格。根据 [Apple 接入说明](https://developer.apple.com/documentation/telephonymessagingkit/creating-a-carrier-messaging-app)，用户的 Apple 账号须在欧盟注册，设备须位于欧盟。开发测试可使用 Apple 提供的相应描述文件。KeeCo 从 iOS 26.1 开始接入，因为该版本开始在 [MMS 通知](https://developer.apple.com/documentation/telephonymessagingkit/mmsservice/incomingmessagenotification/message) 中提供完整彩信。

## 运行边界

- 在合格的 iPhone 上，默认应用设置由用户选择。只有 `TelephonyMessagingSession.shared.isConfiguredForCarrierMessaging` 为真时才能接入运营商服务。退出 KeeCo 账号、停用插件或关闭可信引擎不等于取消默认应用。要停止系统转交，请在 iPhone 的默认应用设置中另选应用。
- 在应用启动时先订阅 SMS、MMS、RCS。收件箱属于本机设备持有人，独立于 KeeCo 账号、账号备份和分享扩展。收件后先写入不备份的应用私有目录，使用 [iOS Protected Unless Open](https://support.apple.com/guide/security/data-protection-classes-secb010e978a/web) 文件保护。通知只提示新信息或故障。设备没有可用的本人验证方式时不能打开收件箱。
- 长按主屏图标选择“运营商信息”、点击通知或从插件页进入，均须通过系统身份验证。锁屏或进入后台关闭已打开的界面，切换账号或会话过期关闭由该插件会话打开的界面。网页端只能查看默认应用状态、通知权限和各服务是否存在可用线路，不能收发或读取短信。
- 支持向单个普通号码发送文本。本人核对号码、线路、协议和正文后，再检查可用性并提交。不会自动换线路、降级协议或重发。SMS 和 MMS 提交不表示送达。RCS 按匹配原线路、对方和原始消息标识的回执更新送达或已读。
- 彩信保存完整内容和各部分。RCS 保存传输元数据，首次查看附件时经用户确认由运营商服务下载，原线路须可用。远程文件须未过期，且使用 HTTPS、大小不超过 16 MiB。完整副本保存后可在本机再次打开。预览限系统可解码的静态图片和 UTF-8 纯文本，不自动加载远程内容或执行商家卡片动作。
- 不迁移系统原有历史。卸载应用会移除本机收件箱。设备无空间、系统队列过期或强制结束应用均可能导致投递失败。真实运营商投递、锁屏接收、设备重启和身份验证需要有资格的设备分别验收。

## 可选构建

在 `apps/mobile/ios/App` 准备好项目 UI 和可信载体后，可用以下命令检查 iPhoneOS 编译。

```sh
xcodebuild -project App.xcodeproj -scheme App -configuration Debug \
  -destination 'generic/platform=iOS' -derivedDataPath "$(mktemp -d)/DerivedData" \
  -disableAutomaticPackageResolution -skipPackageUpdates \
  CODE_SIGNING_ALLOWED=NO KEECO_APP_ENTITLEMENTS=Carrier/App.entitlements build
```

无签名构建只供编译检查。实际构建需要覆盖已有权限和运营商信息资格的本地开发描述文件，并移除 `CODE_SIGNING_ALLOWED=NO`。使用 `codesign --verify --deep --strict` 和 `codesign -d --entitlements :-` 核对应用及扩展，主应用签名必须包含 `com.apple.developer.carrier-messaging-app`。检查主程序最低系统为 26.1，设备族仅为 1。不要在发布流水线中覆盖最低系统或单独改写签名配置标记。

常规工程、独立验收包和模拟器不声明此角色。通过 `NativeTests` 单独运行 `AppTests/KeeCarrierTests` 可在隔离模拟器验证合成消息、身份失效、附件和发送确认。模拟器测试无法验证实际运营商权限。
