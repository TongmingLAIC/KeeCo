# 个人屏幕使用时间

iOS 16 及以上版本使用 Apple [Family Controls](https://developer.apple.com/documentation/familycontrols) 的本人授权和系统选择器。每台设备只保存当前 KeeCo 账号的一项每日计划。主应用把系统返回的选择令牌直接交给 [DeviceActivityCenter](https://developer.apple.com/documentation/deviceactivity/deviceactivitycenter)，不将令牌、应用或网站名称、活动明细写入 KeeCo 的存储、桥接回执或日志。

## 签名和启用

默认 App 不嵌入 KeeCoActivity，不声明这三个动作。开发需要为主应用和扩展分别配置 [Family Controls](https://developer.apple.com/documentation/xcode/configuring-family-controls) 及相同的 App Group。对外分发前，账号所有者需分别申请[主应用与扩展的分发资格](https://developer.apple.com/documentation/familycontrols/requesting-the-family-controls-entitlement)。

在已有上述资格的构建中执行以下步骤。

1. 为 App 目标设置 `KEECO_APP_ENTITLEMENTS = ScreenTime/App.entitlements`。该文件保留普通 App 的权限，增加 `com.apple.developer.family-controls`。修改主应用其他权限时同步检查这两份文件。
2. 分别用 App 和 KeeCoActivity 两个 scheme 构建到同一个产品目录。扩展使用工程提供的 `ScreenTime/Monitor.entitlements`，标识为主应用标识加 `.activity`。两个目标均需有 `group.cn.ac.keeco`。从 `apps/mobile/ios/App` 执行 `python3 ../verify-capabilities.py "$products/App.app" --embed "$products/KeeCoActivity.appex" --output "$build/KeeCo.app"`。目录变量与[文件提供器构建示例](../Provider/README.md)一致。需要同时嵌入文件提供器时，在同一命令中再传入 `--embed "$products/KeeCoProvider.appex"`。
3. 构建后对 App 和内嵌的 KeeCoActivity.appex 分别运行 `codesign --verify --strict` 与 `codesign -d --entitlements :-`。检查二者均有上述权限与组，且开发描述文件符合要求。只有项目配置匹配、扩展存在且共享组可用时，原生桥才提供屏幕使用时间动作。授权结果与计划状态由系统单独确认。

## 使用和失效

- 本人在插件页设置 1 至 1439 分钟后直接进入 Apple 授权和选择器。每次重新选择从空范围开始，保存会替换原计划。取消、未选择或系统拒绝新计划都保留原计划。
- 按设备本地时间每天重复。iOS 17.4 起明确排除建立计划前的使用时间，更早版本由系统决定计入范围。达标后由 [DeviceActivityMonitor](https://developer.apple.com/documentation/deviceactivity/deviceactivitymonitor) 记录当天是否达到阈值，通知获准时才向系统提交通知。系统决定实际回调和展示时机。
- 状态查询和停止不请求系统授权。冷启动时 [authorizationStatus](https://developer.apple.com/documentation/familycontrols/authorizationcenter/authorizationstatus) 可能暂时未确定。若当前会话仍有系统任务，只提供可停止标记，隐藏时长、范围数量和是否达标。
- 停止后清除该计划，系统授权保留。退出、换号、停用插件或会话到期时，旧计划和回调失效。系统挂起主应用时，扩展独立复查有效期，下一次系统回调或应用访问时清理任务。已显示的通知可能已被查看。

## 隔离复验

仅使用新建、名称以 `KeeCo-Native-` 开头的模拟器，在 App 目录执行。先准备项目 Generated 资源，使用独立的 DerivedData，并设置 `SIMULATOR_ID` 与 `DERIVED_DATA`。

```sh
build_native() {
  local scheme="$1"
  shift
  xcodebuild -project App.xcodeproj -scheme "$scheme" -configuration NativeTests \
    -derivedDataPath "$DERIVED_DATA" -destination "platform=iOS Simulator,id=$SIMULATOR_ID" \
    -disableAutomaticPackageResolution -skipPackageUpdates -parallel-testing-enabled NO "$@"
}
build_native App KEECO_SIM_ENTITLEMENTS=ScreenTime/Monitor.entitlements build-for-testing
build_native KeeCoActivity build
products="$DERIVED_DATA/Build/Products/NativeTests-iphonesimulator"
ditto "$products/KeeCoActivity.appex" "$products/App.app/PlugIns/KeeCoActivity.appex"
build_native App -only-testing:AppTests/KeeScreenTimeTests \
  -skip-testing:AppTests/KeeScreenTimeTests/testUnauthenticatedSimulatorCannotInstallAMonitor \
  -skip-testing:AppTests/KeeScreenTimeTests/testIsolatedSystemRegistrationAndStop \
  -skip-testing:AppTests/KeeScreenTimeTests/testIsolatedReplacementAndLeaseInvalidation test-without-building
```

前述配置使用 `group.cn.ac.keeco.native-tests`。测试主机可在模拟器中直接调用原生桥。要复验交互路径，复制该构建的 xctestrun 到同一目录，在 AppTests 的 EnvironmentVariables 设置 `KEECO_EXTERNAL_TOUCH=1`，用 `xcodebuild test-without-building -xctestrun` 单独运行下列用例。

1. `testUnauthenticatedSimulatorCannotInstallAMonitor` 在系统授权时选择不允许，核对取消及未创建计划。
2. `testIsolatedSystemRegistrationAndStop` 在专用模拟器的 Features 菜单中使用虚拟 Face ID 测试本人授权，选择一类并拒绝通知。用例从系统读回真实计划和分钟数，再停止并复查。
3. `testIsolatedReplacementAndLeaseInvalidation` 保存一类、取消下一次编辑、重新选择两类并保存。用例检查取消保留旧计划，保存移除旧计划，切换账号后再次发起选择。为新测试账号保存一分钟的计划，核对到期后系统任务已移除。若另设 `KEECO_WAIT_FOR_ACTIVITY=1`，会在过期前额外观察最多 100 秒的系统达标回调。检查测试附件中的观察结果，未收到回调时不能据此认定实际通知已生效。

模拟器的权限和执行结果只覆盖测试环境。真机需独立验签和验证，不能以模拟器授权代替。
