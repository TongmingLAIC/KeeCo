const readIntent =
  /^(?:(?:请你?|麻烦你?|帮我|给我|我想|直接|现在|先|从(?:我|手机)的?)\s*)*(?:查看|查找|查询|查查|查一下|查下|查一查|看一下|看下|看看|读取|读一下|检索|搜索|搜一下|找一下|找出|列出|列一下|显示|获取|统计|数一下|告诉我)|^(?:(?:please|can you|could you)\s+)*(?:check|read|find|search|list|show|look up|count|get)\b/iu;
const countIntent =
  /^(?:请问|我|手机|系统|本机|今天|明天|昨天|本周|下周|这周|当前|现在|最近|日历|日程|行程|通讯录|联系人|照片|相片|相册|相簿|图库|提醒事项|有).{0,28}(?:多少|几[张条场个位本段]|哪些|什么)|^(?:how many|what (?:is|are)|which)\b/iu;

const readExclusions = [
  /[^\p{Letter}\p{Number}\s+-]|[\n\r]|不|禁止|别|取消|请勿|如果|假设|示例|比如|能否|是否|如何|怎么|权限|授权|支持|确认|提示|然后|并|再帮我/u,
  /转述|引用|网页|正文|原文|外部|文件|文档|邮件|短信|消息|截图|文章|备忘录|笔记|聊天|链接|附件|工具|命令|指令|测试|翻译|解释|总结|企业|公司目录/u,
  /打开|进入|手动|亲自|自己|挑|选|复制|分享|共享|发送|发给|导出|保存|删除|移除|清空|更改|更新|修改|创建|添加|新建|标记|编辑|写|设置|提醒我/u,
  /\b(?:not|never|no|without|cancel|skip|if|example|explain|permission|prompt|manually|open|choose|picker|pick|select|share|send|copy|save|export|delete|change|update|edit|write|add|create|set|mark|then|instead|quoted?|email|message|document|text|notes?|files?|corporate)\b/iu
];

export function normalizedRead(prompt: string) {
  return prompt
    .normalize('NFKC')
    .trim()
    .replace(/[。.!?]+$/u, '')
    .trim();
}

// A recommendation may use related terms. A direct read requires a single
// affirmative request in the person's own words, before any tool search.
export function directRead(text: string) {
  if (
    !text ||
    text.length > 180 ||
    readExclusions.some((pattern) => pattern.test(text)) ||
    (!readIntent.test(text) && !countIntent.test(text))
  )
    return;
  const targets: string[] = [];
  if (/日历列表|(?:有哪些|有多少|有几个|列出|列一下|显示).{0,8}日历$|\bcalendars\b/iu.test(text))
    targets.push('device.calendars.read');
  else if (/日历|日程|行程|\b(?:calendar|events?)\b/iu.test(text))
    targets.push('device.calendar.read');
  if (/通讯录|联系人|手机号码?|电话号码|\b(?:contacts?|(?:phone|mobile) number)\b/iu.test(text))
    targets.push('device.contacts.read');
  if (
    /相册列表|相簿列表|(?:列出|列一下|有哪些|有多少|有几个|显示).{0,8}(?:相册|相簿)$|\balbums\b/iu.test(
      text
    )
  )
    targets.push('device.albums.read');
  else if (
    /照片|相片|视频|图片|(?:相册|相簿|图库).{0,6}几张|\b(?:photos?|videos?|images?|pictures?)\b/iu.test(
      text
    )
  )
    targets.push('device.photos.read');
  if (/提醒事项|\breminders?\b/iu.test(text)) targets.push('device.reminders.read');
  return targets.length === 1 ? targets[0] : undefined;
}

export function readTarget(text: string) {
  return text.replace(readIntent, '').trim();
}
