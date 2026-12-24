import { capabilityActionText } from '@keeco/contracts';
import { requestText } from '../../../../libraries/devices/request.js';
import { alarm, timer } from '../../../../libraries/devices/clock/request.js';

// Keep quoted names opaque while dropping examples and negated requests.
export function requestedShortcut(prompt: string) {
  if (!/快捷指令|\bshortcut\b/iu.test(prompt)) return;
  const names: string[] = [];
  const request = capabilityActionText(
    requestText(prompt).replace(/“[^”\n]+”|「[^」\n]+」|"[^"\n]+"|《[^》\n]+》/gu, (text) => {
      names.push(text.slice(1, -1).trim());
      return '◇' + names.length + '◇';
    }),
    true
  );
  const prefix =
    /(?:运行|执行|打开|启动)\s*(?:名为\s*)?◇(\d+)◇\s*的?\s*快捷指令|\b(?:run|launch|open)\s+(?:(?:the|my)\s+)?◇(\d+)◇\s+shortcut/iu.exec(
      request
    );
  if (prefix) return names[Number(prefix[1] ?? prefix[2]) - 1];
  const suffix =
    /(?:(?:运行|执行|打开|启动)\s*快捷指令\s*(?:名为|叫作|叫做)?|\b(?:run|launch|open)\s+(?:(?:the|my)\s+)?shortcut\s+(?:named\s+)?)\s*[:：]?\s*([^,，。.!?！？;；\n]+)/iu
      .exec(request)?.[1]
      ?.trim();
  if (!suffix) return;
  const quoted = /^◇(\d+)◇/u.exec(suffix);
  if (quoted) return names[Number(quoted[1]) - 1];
  if (
    alarm.test(suffix) ||
    timer.test(suffix) ||
    /^(?:帮我|来|去|一下|吗|吧|\b(?:to|for)\b)/iu.test(suffix)
  )
    return;
  return suffix;
}
