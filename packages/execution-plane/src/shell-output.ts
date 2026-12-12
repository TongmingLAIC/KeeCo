import { StringDecoder } from 'node:string_decoder';

export interface ShellOutputSnapshot {
  text: string;
  totalBytes: number;
  nextOffset: number;
}

// Offsets count UTF-16 units in the decoded stream. The decoder carries an
// incomplete UTF-8 sequence into the next chunk, even across separate polls.
export class ShellOutput {
  private readonly decoder = new StringDecoder('utf8');
  private text = '';
  private totalBytes = 0;
  private nextOffset = 0;
  push(chunk: Buffer) {
    this.totalBytes += chunk.length;
    this.append(this.decoder.write(chunk));
  }
  private append(text: string) {
    this.nextOffset += text.length;
    this.text = (this.text + text).slice(-32_768);
    if (/^[\uDC00-\uDFFF]/u.test(this.text)) this.text = this.text.slice(1);
  }
  snapshot(): ShellOutputSnapshot {
    return { text: this.text, totalBytes: this.totalBytes, nextOffset: this.nextOffset };
  }
  finish() {
    this.append(this.decoder.end());
    return this.snapshot();
  }
}
export function shellOutputAfter(snapshot: ShellOutputSnapshot, offset: number) {
  if (offset > snapshot.nextOffset) throw Error('命令输出位置超出范围。');
  const base = snapshot.nextOffset - snapshot.text.length;
  return {
    ...snapshot,
    text: snapshot.text.slice(Math.max(0, offset - base)),
    truncated: offset < base
  };
}
