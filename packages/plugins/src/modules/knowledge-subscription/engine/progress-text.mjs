export function clipProgressText(guidance, limit = 240) {
  if (guidance.length <= limit) return guidance;
  let end = Math.max(0, limit - 1);
  if (end > 0) {
    const code = guidance.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${guidance.slice(0, end)}…`;
}
