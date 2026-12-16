/**
 * Wording for image CDNs the allowlist refused, and whose they are.
 *
 * The crawler records each refused host against the custom source whose
 * article referenced it, so the notice can name both. Without this a refused
 * CDN looks like any other download failure and the brief stays pictureless
 * with no way to find out why. The text is an instruction to the assistant:
 * it decides, with the person, whether to admit the hosts and then says so.
 */

/** `{ host: [source, …] }` → sorted lines; hosts without any named source are dropped. */
export function refusedImageHostLines(refused) {
  if (!refused || typeof refused !== 'object') return [];
  return Object.entries(refused)
    .filter(
      ([host, sources]) =>
        typeof host === 'string' &&
        host &&
        Array.isArray(sources) &&
        sources.some((source) => typeof source === 'string' && source)
    )
    .map(([host, sources]) => [host, [...new Set(sources.filter(Boolean))]])
    .sort(([a], [b]) => a.localeCompare(b));
}

/** One popup question per refused host. Kept at or under session.question's 160-character limit. */
export function refusedImageHostQuestion(what, host, names) {
  const source = names.join('、') || '该来源';
  const full =
    `本次${what}中，来源「${source}」的配图因域名「${host}」未放行而未显示，` +
    `请问是否要放行该域名以在后续${what}中显示配图？`;
  if (full.length <= 160) return full;
  const shorter = `来源「${source}」的配图域名「${host}」未放行，是否放行以便后续${what}显示配图？`;
  if (shorter.length <= 160) return shorter;
  const prefix = '配图域名「';
  const suffix = '」未放行，是否放行？';
  const room = 160 - prefix.length - suffix.length;
  if (host.length <= room) return prefix + host + suffix;
  // Room includes the ellipsis. A cut between an emoji's pair would put a
  // lone surrogate in the popup question.
  let end = Math.max(0, room - 1);
  if (end > 0 && host.charCodeAt(end - 1) >= 0xd800 && host.charCodeAt(end - 1) <= 0xdbff) end -= 1;
  return prefix + host.slice(0, end) + '…' + suffix;
}

/**
 * One sentence on what was delivered, for the closing reply. Admitting a
 * refused CDN takes several turns (a question per host, then two config
 * calls); the summary of the delivery is two tool results back by then and
 * used to be dropped from the reply that follows the save.
 */
export function deliveredSummary(what, title, itemCount, sources) {
  const count = Number.isInteger(itemCount) && itemCount > 0 ? `共包含${itemCount}条内容` : '';
  const names = Array.isArray(sources) ? sources.filter(Boolean) : [];
  const parts = [
    title ? `本期主题为${title}` : '',
    count,
    names.length ? `来源为${names.join('、')}` : ''
  ].filter(Boolean);
  return parts.length ? `本次${what}${parts.join('，')}。` : '';
}

/** The notice appended to a brief or video result; empty when nothing was refused. */
export function refusedImageHostsNotice(refused, what = '简报', summary = '') {
  const hosts = refusedImageHostLines(refused);
  if (!hosts.length) return '';
  const questions = hosts.map(
    ([host, names]) =>
      `· 来源 ${names.join('、')}，域名 ${host}\n` +
      `  question：${refusedImageHostQuestion(what, host, names)}\n` +
      '  options：["放行", "暂不放行"]'
  );
  return (
    '\n\n---\n' +
    '【给助手的说明，请按下述要求处理】本次有 ' +
    hosts.length +
    ' 个配图域名因未放行而下载失败，所以这些来源在本次' +
    what +
    '里没有配图。严格按下面三步的顺序做，前一步没有全部完成不得进入下一步：\n' +
    '第一步：写总结。总结只说主题、条数和来源，不要出现“是否放行”，也不要出现域名。\n' +
    '第二步：把下面列出的 ' +
    hosts.length +
    ' 个域名全部问完。对每一个域名各调用一次 session.question，用弹窗提问，一次只问一个，' +
    '得到回答后再问下一个，直到最后一个域名也得到回答。必须带 options，禁止不带 options 的自由填写。' +
    'question 和 options 用下面给出的原文，不要改写：\n' +
    questions.join('\n') +
    '\n第三步：所有域名都问完之后，才处理配置，而且只处理一次：先调用 knowledge.config.get 读取当前 networkHosts，' +
    '把第二步中用户选择「放行」的域名一次性全部写成 {"host":"域名","sourceName":"来源名称"} 追加进去（保留全部原有条目），' +
    '再调用 knowledge.config.save 整体保存一次。ffmpeg 与 ffprobe 两项原样传回 get 返回的值，不要改动。' +
    '第二步进行期间，也就是最后一个域名得到回答之前，禁止调用 knowledge.config.get 和 knowledge.config.save，' +
    '禁止问一个域名就保存一次。一个域名都没有被选择「放行」时，不调用任何配置工具。' +
    '放行域名与配音无关，禁止调用 knowledge.speech.get 或 knowledge.speech.save。' +
    '第三步：写最终回复。' +
    (summary ? '以这句总结开头，原样使用，不要改写：' + summary : '') +
    '然后用一句话告诉用户：哪些域名已放行、放行对所有订阅方案生效、下次生成简报或视频时这些来源的图片就能正常下载了。' +
    '本次已生成的' +
    what +
    '不会自动补上配图，不要为了补图重新生成，也不要建议用户重新生成。' +
    '用户选择「暂不放行」或跳过的域名不保存，也不要重复追问。'
  );
}
