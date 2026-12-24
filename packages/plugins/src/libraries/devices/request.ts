// Keep quoted data out of both the shortcut parser and the fallback index.
export function requestText(prompt: string) {
  let fence: string | undefined;
  return prompt
    .split('\n')
    .map((line) => {
      const marker = /^\s*(`{3}|~{3})/u.exec(line)?.[1];
      if (marker && (!fence || fence === marker)) {
        fence = fence ? undefined : marker;
        return '';
      }
      if (fence || /^\s*>/u.test(line)) return '';
      return line.replace(
        /(?:(?:邮件|网页|短信|外部)(?:正文|内容)|引用|原文|\b(?:quoted text|email body|webpage content))\s*[:：].*$/iu,
        ''
      );
    })
    .join('\n');
}
