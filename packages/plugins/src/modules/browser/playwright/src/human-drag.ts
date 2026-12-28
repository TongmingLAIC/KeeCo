import type { HumanDragAction } from '@keeco/interaction-contracts';
import type { CDPSession } from 'playwright';

type Point = HumanDragAction['from'];
type NativePhase = 'dragEnter' | 'dragOver' | 'drop' | 'dragCancel';

/** A held button on one Chromium target. The client renews it while the pointer
 * is stationary; a dead client cannot leave a button held indefinitely. */
export class HeldBrowserDrag {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cleanup?: Promise<void>;
  private pressed = false;
  private entered = false;
  private nativeDrag?: (type: NativePhase, point: Point) => Promise<unknown>;
  private position: Point;
  firstMoveAt: number | undefined;

  constructor(
    private readonly cdp: CDPSession,
    readonly key: string,
    readonly leaseId: string,
    readonly fence: number,
    start: Point,
    private readonly current: () => boolean,
    private readonly onFinish: (afterRelease: boolean) => void
  ) {
    this.position = start;
    cdp.on('Input.dragIntercepted', ({ data }) => {
      this.nativeDrag = (type, point) =>
        cdp.send('Input.dispatchDragEvent', { type, ...point, data });
    });
    this.renew();
  }

  private renew() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.cancel(), 8000);
    this.timer.unref();
  }

  private check() {
    if (this.cleanup || !this.current()) throw new Error('target_changed: 拖拽被中断');
  }

  async press() {
    this.check();
    await this.cdp.send('Input.setInterceptDrags', { enabled: true });
    this.check();
    // Chromium hit-tests mousePressed at these coordinates. A separate hover
    // here would wait for another input acknowledgement before the real press.
    this.pressed = true;
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...this.position,
      button: 'left',
      buttons: 1,
      clickCount: 1
    });
  }

  async move(point: Point) {
    this.check();
    this.renew();
    if (point.x !== this.position.x || point.y !== this.position.y) {
      this.firstMoveAt ??= Date.now();
      this.position = point;
      if (!this.nativeDrag)
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          ...point,
          button: 'left',
          buttons: 1
        });
    }
    this.check();
    if (this.nativeDrag) {
      if (!this.entered) {
        await this.nativeDrag('dragEnter', point);
        this.entered = true;
        this.check();
      }
      await this.nativeDrag('dragOver', point);
    }
  }

  end() {
    this.check();
    return this.finish(true);
  }

  cancel() {
    return this.finish(false).catch(() => {});
  }

  private finish(drop: boolean) {
    clearTimeout(this.timer);
    return (this.cleanup ??= this.release(drop));
  }

  private async release(drop: boolean) {
    // A JavaScript dialog can suspend input acknowledgements. Detaching this
    // gesture's dedicated session bounds cleanup without touching another tab.
    const detach = () => this.cdp.detach().catch(() => {});
    const deadline = setTimeout(() => void detach(), 1000);
    let released = false;
    try {
      if (this.nativeDrag)
        await this.nativeDrag(drop && this.current() ? 'drop' : 'dragCancel', this.position);
      else if (this.pressed)
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          ...(this.current() ? this.position : { x: -1, y: -1 }),
          button: 'left',
          buttons: 0,
          clickCount: drop ? 1 : 0
        });
      released = drop && this.current();
    } catch (error) {
      if (drop) throw error;
    } finally {
      clearTimeout(deadline);
      await detach();
      this.onFinish(released);
    }
  }
}
