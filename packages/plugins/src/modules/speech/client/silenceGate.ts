const hangoverFrames = 15;
const prerollFrames = 3;
const keepaliveFrames = 50;
const calibrationFrames = 20;

const level = (frame: Int16Array) => {
  let sum = 0;
  for (const sample of frame) sum += sample * sample;
  return frame.length ? Math.sqrt(sum / frame.length) : 0;
};

/**
 * Speech recognition is billed per second of audio sent, silence included. The gate
 * withholds sustained silence from the recognizer only; the saved recording is whole.
 * A short tail after speech lets the recognizer close the sentence, the frames just
 * before speech resumes are replayed so its onset survives, and an occasional silent
 * frame keeps the provider connection open. Frames are PCM16 at 16 kHz.
 */
export class SilenceGate {
  private floor = Infinity;
  private seen = 0;
  private quiet = 0;
  private held: Int16Array[] = [];
  private sinceKeepalive = 0;
  sentMs = 0;
  skippedMs = 0;

  push(frame: Int16Array): Int16Array[] {
    const loudness = level(frame);
    // The floor follows the quietest recent audio down at once and drifts up slowly,
    // so continuous speech does not become its own noise floor.
    this.floor = Math.max(20, Math.min(this.floor * 1.002, loudness));
    const speech = this.seen++ < calibrationFrames || loudness > Math.max(this.floor * 2.5, 120);
    this.quiet = speech ? 0 : this.quiet + 1;
    if (this.quiet <= hangoverFrames) {
      const out = [...this.held, frame];
      this.held = [];
      this.sinceKeepalive = 0;
      return this.count(out);
    }
    this.held.push(frame);
    if (this.held.length > prerollFrames) this.skippedMs += this.held.shift()!.length / 16;
    if (++this.sinceKeepalive < keepaliveFrames) return [];
    this.sinceKeepalive = 0;
    return this.count([new Int16Array(1600)]);
  }

  private count(frames: Int16Array[]): Int16Array[] {
    for (const frame of frames) this.sentMs += frame.length / 16;
    return frames;
  }
}
