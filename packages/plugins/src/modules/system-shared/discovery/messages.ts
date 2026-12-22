const messageTools = new Set(['device.sms.compose', 'device.sms.read', 'device.mms.read']);

export function messageRequest(part: string) {
  if (
    /验证码|一次性密码|默认短信|短信应用设置|短信权限|\b(?:otp|verification code|default sms|sms permissions?)\b/iu.test(
      part
    )
  )
    return;
  const mms = /彩信|\bmms\b/iu.test(part);
  if (mms || /短信|\b(?:sms|text messages?)\b/iu.test(part)) {
    if (
      /(?:查看|查一下|查找|查询|读|搜|看看|列出|显示|找出).{0,22}(?:短信|彩信)|(?:短信|彩信).{0,16}(?:有哪些|有什么|记录)|\b(?:read|list|search|show|check|find)\b.{0,48}\b(?:sms|mms|text messages?)\b/iu.test(
        part
      )
    )
      return mms ? 'device.mms.read' : 'device.sms.read';
    if (
      !mms &&
      /(?:起草|写|编|发|撰写|拟|准备|预填|回复|打开).{0,18}短信|短信(?:编辑器|草稿|写给|告诉|发给)|\b(?:write|draft|compose|send|open|prepare)\b.{0,48}\b(?:sms|text messages?)\b/iu.test(
        part
      )
    )
      return 'device.sms.compose';
  }
  if (
    /^\s*(?:please\s+)?text\s+(?!files?\b|messages?\b|documents?\b|to speech\b|in\b)(?:\+?[0-9]{3,}|[A-Z][\p{L}-]{1,24})(?:\s|$)/u.test(
      part
    )
  )
    return 'device.sms.compose';
}

export function isMessageBody(part: string) {
  return /^\s*(?:告诉|说|正文|内容|就写|写上|内容为|\bsay(?:ing)?\b|\btell (?:him|her|them)\b)/iu.test(
    part
  );
}
export function messageMatches(
  name: string,
  messages: ReadonlySet<string>,
  remaining: readonly string[]
) {
  if (messages.size && messageTools.has(name)) return messages.has(name);
  if (
    messages.size &&
    !remaining.length &&
    (name === 'device.signals.read' || name === 'device.systemNotifications.read')
  )
    return false;
  return true;
}
