import { stripVTControlCharacters } from 'node:util';

const MAX_BYTES = 1024 * 1024;

export interface StartupLogView {
  text: string;
  truncated: boolean;
}

/** One launch only. Reading backend.log would also read earlier or concurrent launches. */
export class StartupLog {
  private readonly buffer = Buffer.allocUnsafe(MAX_BYTES);
  private written = 0;

  write(value: Buffer | string): void {
    const chunk = typeof value === 'string' ? Buffer.from(value) : value;
    const skip = Math.max(0, chunk.length - MAX_BYTES);
    const start = (this.written + skip) % MAX_BYTES;
    const copied = chunk.copy(this.buffer, start, skip);
    if (skip + copied < chunk.length) chunk.copy(this.buffer, 0, skip + copied);
    this.written += chunk.length;
  }

  event(label: string, time = new Date()): void {
    const needsNewline = this.written > 0 && this.buffer[(this.written - 1) % MAX_BYTES] !== 10;
    this.write(`${needsNewline ? '\n' : ''}[${time.toISOString()}] ${label}\n`);
  }

  view(privateRoots: string[]): StartupLogView {
    const truncated = this.written > MAX_BYTES;
    const start = this.written % MAX_BYTES;
    const bytes = truncated
      ? Buffer.concat([this.buffer.subarray(start), this.buffer.subarray(0, start)])
      : this.buffer.subarray(0, this.written);
    let text = stripVTControlCharacters(bytes.toString('utf8'));
    if (truncated && text.includes('\n')) text = text.slice(text.indexOf('\n') + 1);
    for (const root of privateRoots.filter(Boolean).sort((a, b) => b.length - a.length)) {
      text = text.replaceAll(root, '…');
      text = text.replaceAll(root.replaceAll('\\', '\\\\'), '…');
    }
    text = text.replace(
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/gu,
      '[…]'
    );
    if (truncated) {
      const keyEnd = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/u.exec(text);
      if (keyEnd) text = '[…]' + text.slice(keyEnd.index + keyEnd[0].length);
    }
    text = text
      .replace(/(\b[a-z][a-z\d+.-]{0,31}:\/\/)[^\s/:@]+:[^\s/@]*@/giu, '$1[…]@')
      .replace(
        /^([ \t]*(?:set-cookie|cookie|authorization|proxy-authorization):)[^\r\n]*/gimu,
        '$1 […]'
      )
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, '$1 […]')
      .replace(
        /("[\w-]{0,64}(?:token|password|secret|api[_-]?key|cookie|authorization|nonce|proof)"[ \t]*:[ \t]*)"(?:\\.|[^"\\])*"/giu,
        '$1"[…]"'
      )
      .replace(
        /(\b[\w-]{0,64}(?:token|password|secret|api[_-]?key|cookie|authorization|nonce|proof)[ \t]*[=:][ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;&]+)/giu,
        '$1[…]'
      );
    return { text: text.trim(), truncated };
  }
}
