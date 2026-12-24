const wifiMention = /无线局域网|wi[-‑‐\s]?fi|\bssid\b/iu;
const bluetoothMention = /蓝牙|bluetooth|\bble\b/iu;
const wifiRead = 'device.wifi.read';
const pairedRead = 'device.bluetooth.read';
const nearbyPick = 'device.bluetooth.pick';

// Joining a network and a one-off battery check start in the plugin. Neither
// requires the model to receive a network name or a list of peripherals.
export function wirelessRequest(part: string) {
  if (wifiMention.test(part)) {
    if (
      /加入|添加|保存|密码|切换到|帮我连|^(?:请)?连接|连上这个|\b(?:join|save|password|connect to)\b/iu.test(
        part
      )
    )
      return 'manual';
    if (/名称|名字|连的是|连接的|连着哪个|哪个网络|\b(?:ssid|name|which network)\b/iu.test(part))
      return wifiRead;
  }
  if (bluetoothMention.test(part)) {
    if (
      /电池|电量|连接到|断开|取消配对|连接我的|连接蓝牙|配对蓝牙|帮我连|\b(?:battery|charge|connect|disconnect|unpair)\b/iu.test(
        part
      )
    )
      return 'manual';
    if (/已配对|配对列表|\bpaired\b/iu.test(part)) return pairedRead;
    if (/附近|扫描|搜索|选择|查找|\b(?:nearby|choose|pick|scan|search|discover)\b/iu.test(part))
      return nearbyPick;
  }
}

export function nfcRequest(part: string) {
  if (!/nfc|ndef/iu.test(part)) return;
  if (/写|覆盖|格式化|锁定|擦除|\b(?:write|format|erase|lock|overwrite)\b/iu.test(part))
    return 'manual';
  if (/读|扫|查看|\b(?:read|scan|inspect)\b/iu.test(part)) return 'device.nfc.read';
}

export function wirelessEntry(name: string) {
  return [wifiRead, pairedRead, nearbyPick].includes(name);
}
