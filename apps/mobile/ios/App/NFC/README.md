# iPhone 读取 NFC 标签

在支持 [Core NFC](https://developer.apple.com/documentation/corenfc/building-an-nfc-tag-reader-app) 的 iPhone 上，用户确认后使用系统扫描面板，读取单个 NDEF 消息中首条支持的文本或网址。最多 4000 个 UTF-16 码元，不打开网址，不写入标签。取消、无法读取和没有支持的记录分别返回不同回执。

开发及分发描述文件均须覆盖主应用的原有权限，并允许 [Near Field Communication Tag Reading](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.nfc.readersession.formats) 的 `TAG` 格式。使用已有签名配置，在 `apps/mobile/ios/App` 执行以下命令。

```sh
build="$(mktemp -d)"
xcodebuild -project App.xcodeproj -scheme App -configuration Debug \
  -destination 'generic/platform=iOS' -derivedDataPath "$build" \
  KEECO_APP_ENTITLEMENTS=NFC/App.entitlements build
python3 ../verify-capabilities.py "$build/Build/Products/Debug-iphoneos/App.app"
```

设置会同时启用 `KEECO_NFC` 和对应签名权限。无需独立注入宏。运行时还会检查正式主应用标识、构建选项、用途说明及读取硬件是否可用。普通构建、独立验收版和模拟器均不公布扫描入口。未签名编译只能验证接线，不能证明可安装或可读标签。
