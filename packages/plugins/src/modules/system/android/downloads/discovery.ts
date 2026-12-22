const downloading = /下载|\bdownloads?\b/iu;

export function downloadTools(text: string, cancel: boolean, query: boolean) {
  const tools: string[] = [];
  if (downloading.test(text)) {
    if (cancel) tools.push('device.downloads.cancel', 'device.downloads.list');
    else if (/(?:打开|进入|\bopen\b).*(?:下载(?:文件夹|目录|界面)|\bdownloads\b)/iu.test(text))
      tools.push('device.downloads.open');
    else if (query || /下载任务|\bdownload jobs?\b/iu.test(text))
      tools.push('device.downloads.list');
    else if (/https:\/\/|直链|链接|\b(?:link|url)\b/iu.test(text))
      tools.push('device.downloads.start');
    else if (/附件|保存到下载|\battachment\b/iu.test(text)) tools.push('device.downloads.save');
  }
  return tools;
}
