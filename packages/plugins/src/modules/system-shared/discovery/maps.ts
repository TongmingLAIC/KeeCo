export const mapSearch = 'device.maps.search';
export const mapRoute = 'device.maps.route';
export const mapOpen = 'device.maps.open';
export const mapLookup = 'device.maps.lookup';
export const locationRead = 'device.location.read';
export const localWeather = 'device.weather.read';

// The native route and navigation actions always depart from the phone's current position.
// A map search can still resolve named places without requesting that position.
export function fixedOrigin(part: string) {
  if (/技术路线|发展路线|路线图|代码|\broadmap\b/iu.test(part)) return false;
  let origin = /(?:起点|出发地)(?:就)?(?:用|为|是|设为|选|在|[:：])\s*(.+)/u.exec(part)?.[1];
  if (
    !origin &&
    /距离|多远|多久|耗时|多长时间|几公里|路线|路程|怎么走|步行|开车|驾车|走路|导航|\b(?:walk|walking|drive|driving|distance|how far|how long|directions)\b/iu.test(
      part
    )
  ) {
    origin =
      /从\s*(.{1,40}?)(?:去|到|前往|出发)/u.exec(part)?.[1] ??
      /\bfrom\s+(.{1,60}?)\s+to\b/iu.exec(part)?.[1];
    if (!origin) {
      const trip = part
        .trim()
        .replace(/^(?:(?:请|帮我|请问|查一下|估算|计算|规划|查询|开车|步行|驾车|走路)\s*)+/u, '');
      origin = /^([\p{L}\p{N} ]{1,32})(?:到|至).{1,36}(?:有?多远|多久|怎么走|距离|几公里)/u.exec(
        trip
      )?.[1];
    }
  }
  return (
    !!origin &&
    !/当前位置|现在的位置|我的位置|我这|这里|此处|\b(?:here|my location|current location)\b/iu.test(
      origin
    )
  );
}

// Android lookup opens another app. Only an explicit handoff may use it
// instead of a search that returns coordinates to this task.
export function mapRequest(part: string) {
  if (/技术路线|发展路线|路线图|流程图|思维导图|\broadmap\b/iu.test(part)) return;
  const search = /查|搜|找|检索|\b(?:find|search|look up|locate)\b/iu.test(part);
  if (
    /打开(?:系统|手机|苹果|高德|百度|谷歌)?(?:地图|路线)|(?:开始|启动|打开)导航|导航(?:到|去|至)|\b(?:navigate to|open (?:the |apple |google )?(?:maps?|route|directions))\b/iu.test(
      part
    )
  )
    return search ? [mapLookup, mapSearch, mapOpen] : [mapOpen];
  if (search && /在.{0,6}地图应用(?:里|中|上)|\bin (?:apple |google )?maps\b/iu.test(part))
    return [mapLookup, mapSearch];
  const travel =
    /当前位置|从这里|离我|距我|车程|路程|路线/u.test(part) ||
    (/驾车|开车|步行|走路/u.test(part) && /前往|去|到/u.test(part));
  if (
    (travel &&
      /多远|多久|耗时|多长时间|几分钟|几公里|多少公里|预计时间|(?:到|去).{0,28}距离|距离.{0,28}(?:到|去)/u.test(
        part
      )) ||
    /(?:到|去).{1,24}(?:多远|几公里|多少公里|怎么走)|(?:计算|估算|规划|查询|查一下).{0,24}(?:路线|路程|到.{1,20}距离)|\b(?:how far (?:is|to)|(?:driving|walking|travel) (?:time|distance) to|how long .{0,24}(?:drive|walk) to)\b/iu.test(
      part
    )
  )
    return [mapRoute, mapSearch];
  if (
    search &&
    /附近|地点|地名|地图|经纬度|地理坐标|坐标\s*$|地址\s*$|最近的.{0,8}(?:站|店|医院|银行)|\b(?:nearby|near me|places?|coordinates|on the map|address of)\b/iu.test(
      part
    ) &&
    !/邮箱|邮件|网址|内存|IP地址|蓝牙|设备|Wi-Fi|联系人|通讯录|文件|代码|\b(?:email|device|bluetooth|memory|ip address)\b/iu.test(
      part
    )
  )
    return [mapSearch];
}

export function mapScope(text: string, parts: readonly string[]) {
  const fixed = parts.some(fixedOrigin);
  // actionText removes negative clauses. Keep explicit privacy exclusions for subsequent
  // discovery and already-loaded tools, even when the positive request only names a place.
  const noLocation =
    /不定位|(?:不要|不用|无需|请勿|禁止|别|不使用|不获取|不读取)[^,，。;；\n]{0,10}(?:定位|当前位置|我的位置|位置权限)|\b(?:without|do not|don['’]t|never|no)\b[^,.;\n]{0,25}\b(?:location|gps)\b/iu.test(
      text
    );
  const noNavigation =
    /(?:不要|不用|无需|请勿|禁止|别)[^,，。;；\n]{0,8}(?:导航|打开地图)|\b(?:without|do not|don['’]t|never)\b[^,.;\n]{0,14}\b(?:navigat\w*|open\w* maps?)\b/iu.test(
      text
    );
  const blockedMap = (name: string) =>
    ((fixed || noLocation) && [mapRoute, mapOpen, mapLookup].includes(name)) ||
    (noNavigation && [mapOpen, mapLookup].includes(name));
  function allows(name: string, remaining: readonly string[], locationReminder: boolean) {
    if (blockedMap(name) || (noLocation && [locationRead, localWeather].includes(name)))
      return false;
    if (fixed || locationReminder) {
      if (
        name === locationRead &&
        !remaining.some((part) => /当前位置|我的位置|定位|\bmy location\b/iu.test(part))
      )
        return false;
      if (name === localWeather && !remaining.some((part) => /天气|\bweather\b/iu.test(part)))
        return false;
    }
    return true;
  }
  return { fixed, blockedMap, allows };
}

export function mapMatches(
  name: string,
  maps: ReadonlySet<string>,
  request: string,
  remaining: readonly string[]
) {
  if (maps.size) {
    if (name.startsWith('device.maps.')) return maps.has(name) || name === mapSearch;
    if (name === 'device.clipboard.write' && !/复制|剪贴板|\b(?:copy|clipboard)\b/iu.test(request))
      return false;
    if (
      name === 'device.browser.open' &&
      !/网页|浏览器|https?:\/\/|\b(?:website|browser|url)\b/iu.test(request)
    )
      return false;
    if (
      name === 'device.app.open' &&
      !remaining.some((part) => /打开|启动|\b(?:open|launch)\b/iu.test(part))
    )
      return false;
  }
}

export function mapSearchTerm(
  action: string,
  maps: ReadonlySet<string>,
  locationReminder: boolean,
  available?: (name: string) => boolean
) {
  if (
    maps.has(mapSearch) &&
    (fixedOrigin(action) || (locationReminder && /地点|坐标|经纬度|\bcoordinates\b/iu.test(action)))
  )
    return 'maps.search';
  const map =
    maps.size &&
    mapRequest(action)?.find((name) => maps.has(name) && (!available || available(name)));
  if (map) return map.slice('device.'.length);
}
