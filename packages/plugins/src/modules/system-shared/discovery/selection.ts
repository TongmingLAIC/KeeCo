export const batchExport = 'device.files.export';
export const photoSave = 'device.photo.save';
export const photoLibraryReads = new Set([
  'device.photos.read',
  'device.photo.fetch',
  'device.albums.read'
]);

export function existingPhotoPreview(request: string) {
  return (
    /显示|展示|预览|看看|查看|看一下|\b(?:show|display|view|preview)\b/iu.test(request) &&
    /(?:[这那](?:些|[一二两三四五六七八几\d]*[张个])|上面|刚才|上传|附件|会话|对话).{0,8}(?:照片|相片|图片|图)|\b(?:this|that|these|those|attached|uploaded) (?:photos?|pictures?|images?|screenshots?)\b/iu.test(
      request
    ) &&
    !/相册|相簿|图库|最近|最新|\b(?:albums?|gallery|camera roll|photo library|latest|recent)\b/iu.test(
      request
    )
  );
}

export function requestsPhotoSave(part: string) {
  const action = part
    .trim()
    .replace(
      /^(?:(?:请你?|麻烦你?|帮我|帮忙|给我|我想|可以|能不能|能否?|现在|先|再|直接)\s*|(?:please|can you|could you|would you|then)\s+)+/iu,
      ''
    )
    .replace(/(?:吧|吗|好吗|可以吗)?[。.!?]{0,5}$/u, '')
    .trim();
  if (/不|别|勿|禁止|取消|怎么|如何|是否|\b(?:not|never|without|instead of)\b/iu.test(action))
    return false;
  if (/^(?:save|add|store|export|put)\b/iu.test(action))
    return (
      /\b(?:to|in|into) (?:(?:my|the|phone|device|system) )*(?:photos|album|camera roll|photo library|gallery)$/iu.test(
        action
      ) || /^save\b.{0,48}\b(?:photos?|images?|pictures?|screenshots?)$/iu.test(action)
    );
  return (
    /^(?:(?:把|将).{1,48})?(?:保存|存|另存|添加|放|导出).{0,32}[到至进入在](?:手机|系统|本机|我的?|照片|的|\s)*(?:相册|相簿|图库)[里中]?$/u.test(
      action
    ) ||
    /^(?:保存|存下|存一下)(?!的|到|至).{0,32}(?:照片|相片|图片|图)(?:下来|起来)?$/u.test(action) ||
    /^(?:把|将).{0,32}(?:照片|相片|图片|图)(?:都|全部|一起)?(?:保存|存)(?:下来|起来|一下)?$/u.test(
      action
    )
  );
}

export function requestsBatchExport(part: string) {
  if (!/导出|另存|保存|\b(?:save|export)\b/iu.test(part)) return false;
  if (
    /相册|照片图库|打印|压缩|打包|\b(?:camera roll|photo library|zip|archive|print)\b/iu.test(part)
  )
    return false;
  return /(?:批量|一起|所有|全部|多个|多份|这些|这批|本轮|[二两三四五六七八2-8]\s*[个份项]).{0,12}(?:附件|文件(?!夹))|(?:附件|文件(?!夹)).{0,10}(?:批量|一起|全部)|\b(?:attachments|attached files|(?:both|all|these|multiple|[2-8]|two|three|four|five|six|seven|eight) files)\b/iu.test(
    part
  );
}

const contacts = /通讯录|联系人|手机号|电话号|号码|\b(?:contacts?|(?:phone|mobile) number)\b/iu;
const media =
  /相册|照片|相片|图库|视频|图片|\b(?:photos?|videos?|pictures?|images?|camera roll)\b/iu;

export const folder = /文件夹|目录|\b(?:folders?|director(?:y|ies))\b/iu;
const grantedScope =
  /已(?:经)?.{0,16}授权|授权(?:过|了|的)|已有访问权限|允许(?:访问|读取)的|可访问的|\b(?:authori[sz]ed|granted|permitted|accessible)\b/iu;
const personalSelection =
  /(?:让我|我来|自己|亲自|手动).{0,24}(?:挑|选)|选择器|\b(?:let me (?:pick|choose|select)|manually (?:pick|choose|select)|picker)\b/iu;

// An existing grant names the source, not the file type. A photo inside a
// granted directory has a folder-relative path, not a photo-library ref.
export function scopedSource(part: string, existingFolder = false) {
  if (
    /撤销|撤回|收回|解除|取消|删除|移除|修改|编辑|设置|管理|保存|导出|新增|新建|创建|未授权|没有授权|企业|公司目录|快捷|桌面|\b(?:revoke|remove|delete|edit|manage|save|export|create|corporate|shortcut)\b/iu.test(
      part
    )
  )
    return;
  const granted = grantedScope.test(part);
  if (
    folder.test(part) &&
    (/文件夹选择器|重新授权|\b(?:folder picker|grant access to|re-?authori[sz]e)\b/iu.test(part) ||
      (!granted && /授权(?:另|一|这|新|给)|授予.{0,24}访问权/u.test(part)))
  )
    return 'device.folder.grant';
  if (personalSelection.test(part)) return;
  if (
    (existingFolder &&
      /里面|其中|从中|(?:该|这个)?(?:目录|文件夹)里|\b(?:in it|inside it|from that folder)\b/iu.test(
        part
      ) &&
      /文件|内容|文档|PDF|查找|列出|取出|\b(?:files?|documents?|contents?)\b/iu.test(part)) ||
    /(?:从|在|找出|列出|查找)授权(?:文件夹|目录)|(?:查|看|列出).{0,8}(?:文件夹|目录)授权/u.test(
      part
    )
  )
    return 'device.folders.read';
  if (!granted) return;
  if (folder.test(part)) return 'device.folders.read';
  if (contacts.test(part) && !media.test(part)) return 'device.contacts.read';
  if (/相簿|\balbums?\b/iu.test(part) && !media.test(part)) return 'device.albums.read';
  if (media.test(part) && !contacts.test(part)) return 'device.photos.read';
}

export function selectionTool(part: string) {
  const personal = personalSelection.test(part);
  if (
    (!personal && /授权/u.test(part)) ||
    /删除|修改|编辑|保存|导出|下载|已选|选中|选择的|选项|权限|选择范围|桌面|快捷|默认|\b(?:delete|remove|edit|save|export|download|selected|shortcut|default|permissions?)\b/iu.test(
      part
    )
  )
    return;
  // A person picking from Recents does not need the agent to enumerate the library.
  if (
    (personal && folder.test(part) && /文件(?!夹)|PDF|\bfiles?\b/iu.test(part)) ||
    /文件选择器|(?:打开|让我|自己|亲自|从文件).{0,12}(?:选择?|选取|挑).{0,10}文件(?!夹)|(?:选择|选取|挑选)(?:一个|几个|多份|一些)?文件(?!夹)|\b(?:file picker|(?:pick|choose|select) (?:a |some |the )?files?)\b/iu.test(
      part
    )
  )
    return 'device.file.pick';
  if (!personal && /最近|最新|\b(?:latest|recent)\b/iu.test(part)) {
    if (
      /照片|相片|图片|视频|\b(?:photos?|videos?|pictures?|images?)\b/iu.test(part) &&
      /查|搜|看|读|找|获取|取用|取出|(?:相册|图库)(?:里|中)?取|列出|多少|几张|\b(?:show|read|find|list|get|fetch|count)\b/iu.test(
        part
      )
    )
      return 'device.photos.read';
    return;
  }
  const select =
    personal ||
    (!part.includes('筛选') &&
      (/(?:选择?|挑选?)(?:取|出|一下)?\s*(?:[一二两三四五六七八几\d]+)?(?:个|位|张|段|些)?(?:联系|号码|电话|手机|照片|图片|视频|相片)|\b(?:choose|pick|select)\b/iu.test(
        part
      ) ||
        /(?:通讯录|联系人|相册|图库)(?:中|里|内)?\s*(?:选|挑)|(?:选|挑)(?:择|选|取)?一下/u.test(
          part
        )));
  if (select && media.test(part) && !/选(?:择)?(?:一个)?联系人/u.test(part))
    return 'device.media.pick';
  if (contacts.test(part)) {
    if (select) return 'device.contact.pick';
    if (
      /查找|搜索|筛选|查一下|查一查|查下|列出|查看|读取|(?:通讯录|联系人)(?:中|里)?找|\b(?:lookup|look up|find|search|list|read)\b/iu.test(
        part
      ) &&
      /通讯录|联系人|手机号|电话号码|\b(?:contacts?|(?:phone|mobile) number)\b/iu.test(part)
    )
      return 'device.contacts.read';
  }
}

export function pickerQualifier(part: string, selections: ReadonlySet<string>) {
  // "打开通讯录，选个号码" describes a single picker even with a comma.
  if (
    selections.has('device.contact.pick') &&
    /^(?:请|帮我)?打开(?:系统|手机)?(?:通讯录|联系人)$/u.test(part)
  )
    return false;
  if (
    selections.has('device.media.pick') &&
    /^(?:请|帮我)?打开(?:系统|手机)?(?:相册|图库)$/u.test(part)
  )
    return false;
  return true;
}

export function selectionMatches(
  name: string,
  selections: ReadonlySet<string>,
  prompt: string,
  request: string
) {
  if (
    (name === 'device.contacts.read' && contacts.test(prompt) && !contacts.test(request)) ||
    (photoLibraryReads.has(name) && media.test(prompt) && !media.test(request))
  )
    return false;
  if (
    selections.has('device.photos.read') &&
    ['device.photo.fetch', 'device.albums.read'].includes(name)
  )
    return true;
  if (selections.has('device.albums.read') && name === 'device.photos.read') return true;
  if (
    (selections.has('device.folders.read') || selections.has('device.folder.grant')) &&
    (name === 'device.folder.list' || name === 'device.folder.fetch')
  )
    return true;
}

export function pickerMatches(
  name: string,
  selections: ReadonlySet<string>,
  remaining: readonly string[]
) {
  if (
    selections.has('device.contact.pick') &&
    !remaining.some((part) => contacts.test(part)) &&
    (name.startsWith('device.contact.') || name === 'device.contacts.read')
  )
    return selections.has(name);
  if (
    selections.has('device.media.pick') &&
    !remaining.some((part) => media.test(part)) &&
    photoLibraryReads.has(name)
  )
    return false;
  return true;
}
