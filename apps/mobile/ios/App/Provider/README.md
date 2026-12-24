# iOS 只读文件提供器

`KeeCoProvider` 是 App.xcodeproj 中独立的 iOS 16+ 扩展。默认 App 不嵌入它。只有包内存在匹配的扩展、应用组可访问时，原生桥才会声明 `provider.publish`、`provider.list` 和 `provider.remove`。

真机分发需要为 `ac.cn.tlaic.keeco.provider` 配置包含 `group.cn.ac.keeco` 的描述文件，由分发构建把已签名的 `KeeCoProvider.appex` 嵌入 App 的 PlugIns 目录。不得用通配描述文件代替该授权。

从 `apps/mobile/ios/App` 使用同一配置、目标平台和 DerivedData 依次构建 App 与 KeeCoProvider。以下是使用本地现有描述文件的示例，输出放在新的目录内。

```sh
build="$(mktemp -d)"
for target in App KeeCoProvider; do
  xcodebuild -project App.xcodeproj -scheme "$target" -configuration Debug \
    -destination 'generic/platform=iOS' -derivedDataPath "$build" build || exit 1
done
products="$build/Build/Products/Debug-iphoneos"
python3 ../verify-capabilities.py "$products/App.app" \
  --embed "$products/KeeCoProvider.appex" --output "$build/KeeCo.app"
python3 ../verify-capabilities.py "$build/KeeCo.app"
```

脚本在新副本上嵌入扩展，用原签名身份重新签名，复查标识、团队、版本、应用组及签名。开发包还检查各目标有共同授权的设备。缺少扩展资格时保留原包，不修改开发者账户。

确认发布后，在系统“文件”→“浏览”→“位置”中打开 KeeCo。若系统未显示位置，可在“浏览”页的“更多”→“编辑”中查看是否已启用。每个副本限 16 MiB，每个账号同时最多 100 份、合计 64 MiB。同名副本需先撤销。

扩展使用 iOS 的 [NSFileProviderExtension](https://developer.apple.com/documentation/fileprovider/nsfileproviderextension)。它只从共享组的 `published-copies` 取用已批准的副本，按系统请求交付至 File Provider Storage 内独立的只读目录。主应用的 Documents、配置和原始附件均不对外提供。

授权在发布十分钟后或当前会话到期时失效，取较早者。切换账号、注销或撤销都会使原编号失效。系统可能索引文件名，保留预览或下载的内容，撤销无法收回已取走的内容。

## 隔离验收

在已准备好 Generated 资源的 App 目录，用同一个临时 DerivedData 和新建的模拟器运行以下步骤。NativeTests 的模拟器构建只使用 `group.cn.ac.keeco.native-tests`。真机验收包不使用任何应用组。

1. 在 NativeTests 配置下，用 App scheme 执行 build-for-testing，再用 KeeCoProvider scheme 执行 build。
2. 按上例将产品路径切换为 `NativeTests-iphonesimulator`，以 `--output` 生成临时 App 副本。先移走临时构建目录中原来的 App.app，再将验证后的副本放回同名位置。若启用个人屏幕使用时间，还要一起传入 `--embed "$products/KeeCoActivity.appex"`。
3. 用 App scheme 执行 test-without-building，关闭并行测试，选择 AppTests/KeeNativeBridgeIntegrationTests 下的 testFileProviderConditionalDiscovery、testPublishedCopyLeaseAndIsolation、testEmbeddedFileProvider、testProviderUserVisibleURL、testProviderSessionSwitch、testProviderSessionRevocation 和 testProviderSessionExpiry。
4. 确认所有用例通过且无跳过。通过系统返回的用户可见 URL 读回内容，核查只读、撤销、切换账号和过期。验收后删除专用模拟器和临时 DerivedData。
