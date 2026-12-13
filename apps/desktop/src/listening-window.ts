import { BrowserWindow, screen } from 'electron';
import { desktopText, type DesktopLanguage } from './localization.js';
import type { CompanionIntent, CompanionSnapshot } from './protocol.js';

const text = (value: unknown, max: number): string => {
  if (typeof value !== 'string' || value.length > max) throw new Error('invalid_companion');
  return value;
};
const flag = (value: unknown): boolean => {
  if (typeof value !== 'boolean') throw new Error('invalid_companion');
  return value;
};
const list = (value: unknown, max: number): Record<string, unknown>[] => {
  if (!Array.isArray(value) || value.length > max) throw new Error('invalid_companion');
  return value.map((item: unknown) => {
    if (item === null || typeof item !== 'object') throw new Error('invalid_companion');
    return item as Record<string, unknown>;
  });
};

/** The renderer's display data is copied field by field; nothing else reaches the floating page. */
export function parseCompanionSnapshot(value: unknown): CompanionSnapshot {
  if (value === null || typeof value !== 'object') throw new Error('invalid_companion');
  const input = value as Record<string, unknown>;
  const card = input['card'];
  const share = input['share'];
  if (typeof share !== 'number' || !(share >= 0 && share <= 1))
    throw new Error('invalid_companion');
  return {
    state: text(input['state'], 40),
    clock: text(input['clock'], 20),
    topic: text(input['topic'], 200),
    live: flag(input['live']),
    quiet: flag(input['quiet']),
    listening: flag(input['listening']),
    card:
      card === null
        ? null
        : (([item]) => ({
            id: text(item!['id'], 80),
            kind: text(item!['kind'], 40),
            label: text(item!['label'], 80),
            text: text(item!['text'], 2000),
            mutable: flag(item!['mutable'])
          }))(list([card], 1)),
    trail: list(input['trail'], 60).map((item) => ({
      topic: text(item['topic'], 200),
      summary: text(item['summary'], 4000),
      time: text(item['time'], 20),
      current: flag(item['current'])
    })),
    entries: list(input['entries'], 40).map((item) => ({
      id: text(item['id'], 80),
      label: text(item['label'], 80),
      question: text(item['question'], 600),
      text: text(item['text'], 2000)
    })),
    note: text(input['note'], 200),
    allowance: text(input['allowance'], 80),
    share,
    asking: flag(input['asking']),
    askError: text(input['askError'], 400)
  };
}

function parseIntent(
  value: unknown
): CompanionIntent | { type: 'size'; width: number; height: number } | null {
  if (value === null || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  switch (input['type']) {
    case 'mark':
    case 'end':
    case 'open':
      return { type: input['type'] };
    case 'quiet':
      return typeof input['value'] === 'boolean' ? { type: 'quiet', value: input['value'] } : null;
    case 'mute':
      return typeof input['kind'] === 'string' && /^[a-z]{1,40}$/.test(input['kind'])
        ? { type: 'mute', kind: input['kind'] }
        : null;
    case 'ask': {
      const question = typeof input['question'] === 'string' ? input['question'].trim() : '';
      return question && question.length <= 500 ? { type: 'ask', question } : null;
    }
    case 'size':
      return Number.isFinite(input['width']) && Number.isFinite(input['height'])
        ? {
            type: 'size',
            width: Math.min(460, Math.max(120, Math.ceil(input['width'] as number))),
            height: Math.min(720, Math.max(60, Math.ceil(input['height'] as number)))
          }
        : null;
    default:
      return null;
  }
}

const styles = `
:root { color-scheme: light dark; font: 14px/1.5 'PingFang SC','Microsoft YaHei',system-ui,sans-serif;
  --bg:#fff; --fill:#f3f5f9; --text:#171717; --muted:#5c5c5c; --line:#d4d4d4; --split:#e5e5e5;
  --primary:#3264d6; --accent:#2a55b8; --on:#fff; --ok:#2f9e62; }
@media (prefers-color-scheme: dark) { :root { --bg:#1c1c1c; --fill:#2a2a2a; --text:#f0f0f0;
  --muted:#a8a8a8; --line:#3d3d3d; --split:#333; --primary:#5b86e6; --accent:#8fb0f5; } }
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; overflow: hidden; color: var(--text); }
#root { position: absolute; top: 12px; right: 12px; display: flex; flex-direction: column;
  align-items: flex-end; gap: 8px; }
button, input { font: inherit; color: inherit; }
button { cursor: pointer; min-height: 36px; padding: 0 12px; border: 1px solid var(--line);
  border-radius: 8px; background: var(--bg); }
button:focus-visible, input:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
button:disabled { opacity: .5; cursor: default; }
.primary { border-color: var(--primary); background: var(--primary); color: var(--on); font-weight: 500; }
.plain { min-width: 36px; padding: 0; border: 0; background: transparent; color: var(--muted); font-size: 18px; }
.capsule { display: flex; align-items: center; gap: 8px; height: 44px; max-width: 340px; padding: 0 6px 0 0;
  border: 1px solid var(--line); border-radius: 22px; background: var(--bg); box-shadow: 0 4px 12px rgba(0,0,0,.18); }
.capsule button { display: flex; align-items: center; gap: 8px; min-width: 0; height: 100%; border: 0;
  border-radius: 22px; background: transparent; padding: 0 10px 0 4px; }
.grip { width: 20px; height: 100%; margin-left: 8px; -webkit-app-region: drag; cursor: grab;
  background: radial-gradient(var(--line) 1.5px, transparent 2px) center / 6px 6px; }
.dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
.dot.live { background: var(--ok); animation: pulse 1.8s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .35; transform: scale(1.7); } }
@media (prefers-reduced-motion: reduce) { .dot.live { animation: none; } }
.topic { overflow: hidden; color: var(--muted); text-overflow: ellipsis; white-space: nowrap; }
.clock, .muted { color: var(--muted); font-variant-numeric: tabular-nums; }
.box { border: 1px solid var(--line); border-radius: 12px; background: var(--bg);
  box-shadow: 0 6px 16px rgba(0,0,0,.2); }
.card { width: 340px; padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; }
.row { display: flex; align-items: center; gap: 8px; }
.between { justify-content: space-between; }
.tag { color: var(--accent); font-size: 12px; font-weight: 600; }
.card p { margin: 0; font-size: 15px; line-height: 1.7; }
.toast { padding: 4px 12px; font-size: 12px; color: var(--muted); }
.panel { width: 380px; height: 600px; display: flex; flex-direction: column; overflow: hidden; }
.head { padding: 10px 8px 10px 16px; border-bottom: 1px solid var(--split); -webkit-app-region: drag; }
.head button { -webkit-app-region: no-drag; }
.head strong { font-size: 16px; }
.grow { flex: 1; min-width: 0; }
.tools { padding: 10px 16px; border-bottom: 1px solid var(--split); }
.tools button, .foot .ask input { flex: 1; }
.feed { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.feed h3 { margin: 0 0 4px; font-size: 12px; font-weight: 400; color: var(--muted); }
.trail { display: flex; justify-content: space-between; gap: 12px; line-height: 1.6; }
.trail span:first-child { color: var(--muted); }
.trail b { margin-right: 8px; font-weight: 500; color: var(--text); }
.trail.current span:first-child { color: var(--text); }
.trail.current .clock { color: var(--accent); }
.bubble { align-self: flex-start; max-width: 300px; padding: 8px 12px; border-radius: 12px;
  background: var(--fill); font-size: 15px; line-height: 1.7; overflow-wrap: anywhere; }
.bubble .tag { display: block; }
.bubble.mine { align-self: flex-end; background: var(--primary); color: var(--on); }
.note { align-self: center; font-size: 12px; color: var(--muted); text-align: center; }
.error { color: #d93025; font-size: 12px; }
.foot { padding: 10px 16px; border-top: 1px solid var(--split); display: flex; flex-direction: column; gap: 8px; }
.foot input { height: 36px; min-width: 0; padding: 0 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); }
.small { font-size: 12px; }
`;

/** Runs in the floating page. It only builds text nodes from the data it is handed. */
export const companionPageScript = (labels: Record<string, string>) => `(() => {
  const L = ${JSON.stringify(labels)};
  const root = document.getElementById('root');
  let model = null, open = false, seen, started = false, toast = false, draft = '', size = '';
  let waiting = null, expiry = 0;
  const queue = [];
  const emit = (intent) => {
    if (waiting) { const resolve = waiting; waiting = null; resolve(intent); } else queue.push(intent);
  };
  window.__next = () => new Promise((resolve) => {
    if (queue.length) resolve(queue.shift()); else waiting = resolve;
  });
  const el = (tag, props, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (key === 'onclick') node.addEventListener('click', value);
      else if (key === 'class') node.className = value;
      else if (value !== false && value !== undefined) node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat())
      if (child) node.append(child.nodeType ? child : document.createTextNode(String(child)));
    return node;
  };
  const dot = () => el('span', { class: 'dot' + (model.live ? ' live' : ''), 'aria-hidden': 'true' });
  const submit = () => {
    const question = draft.trim();
    if (!question || model.asking) return;
    draft = '';
    emit({ type: 'ask', question });
    draw();
  };
  function collapsed() {
    const card = model.listening && !model.quiet && model.card && model.card.id !== seen ? model.card : null;
    clearTimeout(expiry);
    if (card) expiry = setTimeout(() => { seen = card.id; draw(); }, 30000);
    return [
      el('div', { class: 'capsule' },
        el('span', { class: 'grip', title: L.move }),
        el('button', { 'aria-label': L.expand, onclick: () => { open = true; seen = model.card && model.card.id; draw(); } },
          dot(), el('strong', {}, model.state),
          model.topic && el('span', { class: 'topic' }, model.topic),
          el('span', { class: 'clock' }, model.clock))),
      card && el('section', { class: 'box card', role: 'status', 'aria-label': L.remark },
        el('div', { class: 'row between' }, el('span', { class: 'tag' }, card.label),
          el('button', { class: 'plain', 'aria-label': L.dismiss, onclick: () => { seen = card.id; draw(); } }, '×')),
        el('p', {}, card.text),
        el('div', { class: 'row' },
          el('button', { class: 'primary', onclick: () => { open = true; seen = card.id; draw(); } }, L.detail),
          card.mutable && el('button', { onclick: () => {
            emit({ type: 'mute', kind: card.kind });
            seen = card.id; toast = true; draw();
            setTimeout(() => { toast = false; draw(); }, 2600);
          } }, L.less))),
      toast && el('div', { class: 'box toast', role: 'status' }, L.muted)
    ];
  }
  function panel() {
    const input = el('input', { id: 'ask', maxlength: '500', placeholder: L.placeholder, 'aria-label': L.ask });
    input.value = draft;
    input.addEventListener('input', () => { draft = input.value; send.disabled = !draft.trim() || model.asking; });
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) submit(); });
    const send = el('button', { class: 'primary', onclick: submit }, L.send);
    send.disabled = !draft.trim() || model.asking;
    const mark = el('button', { onclick: () => emit({ type: 'mark' }) }, L.mark);
    mark.disabled = !model.listening;
    return el('section', { class: 'box panel', 'aria-label': L.name },
      el('div', { class: 'row head' }, dot(), el('strong', {}, L.name),
        el('span', { class: 'grow muted' }, model.state + ' · ' + model.clock),
        el('button', { class: 'plain', 'aria-label': L.collapse, onclick: () => { open = false; draw(); } }, '⌃')),
      el('div', { class: 'row tools' },
        el('button', { 'aria-pressed': String(model.quiet), onclick: () => emit({ type: 'quiet', value: !model.quiet }) },
          model.quiet ? L.resume : L.quiet),
        mark),
      el('div', { class: 'feed', id: 'feed' },
        model.trail.length
          ? el('div', {}, el('h3', {}, L.trail), model.trail.map((item) =>
              el('div', { class: 'trail' + (item.current ? ' current' : '') },
                el('span', {}, el('b', {}, item.topic), item.summary),
                el('span', { class: 'clock' }, item.time))))
          : el('div', { class: 'note' }, L.empty),
        model.entries.map((entry) => entry.question
          ? [el('div', { class: 'bubble mine' }, entry.question), el('div', { class: 'bubble' }, entry.text)]
          : el('div', { class: 'bubble' }, el('span', { class: 'tag' }, entry.label), entry.text)),
        model.asking && el('div', { class: 'note', role: 'status' }, L.asking),
        model.note && el('div', { class: 'note', role: 'status' }, model.note)),
      el('div', { class: 'foot' },
        model.askError && el('div', { class: 'error', role: 'alert' }, model.askError),
        el('div', { class: 'row ask' }, input, send),
        el('div', { class: 'row between' },
          el('span', { class: 'muted small' }, model.allowance),
          el('button', { onclick: () => emit({ type: 'open' }) }, L.record),
          el('button', { onclick: () => emit({ type: 'end' }) }, L.end))));
  }
  function draw() {
    if (!model) return;
    const typing = document.activeElement && document.activeElement.id === 'ask';
    const caret = typing ? document.activeElement.selectionStart : 0;
    const feed = document.getElementById('feed');
    const pinned = !feed || feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 24;
    const offset = feed ? feed.scrollTop : 0;
    root.replaceChildren(...[open ? panel() : collapsed()].flat().filter(Boolean));
    const next = document.getElementById('feed');
    if (next) next.scrollTop = pinned ? next.scrollHeight : offset;
    if (typing && open) {
      const input = document.getElementById('ask');
      input.focus();
      input.setSelectionRange(caret, caret);
    }
    const box = root.getBoundingClientRect();
    const measured = Math.ceil(box.width + 24) + 'x' + Math.ceil(box.height + 28);
    if (measured !== size) {
      size = measured;
      emit({ type: 'size', width: Math.ceil(box.width + 24), height: Math.ceil(box.height + 28) });
    }
  }
  window.__render = (next) => {
    model = next;
    if (!started) { started = true; seen = model.card && model.card.id; }
    draw();
  };
})()`;

export interface CompanionHost {
  main(): BrowserWindow | null;
  language(): DesktopLanguage;
  intent(intent: CompanionIntent): void;
  focusMain(): void;
}

/**
 * The listening companion above other applications. The page has no preload, no network and
 * no workspace session: it draws validated display data and returns a fixed set of intents.
 */
export class ListeningWindow {
  private window: BrowserWindow | null = null;
  private ready = false;
  private snapshot: CompanionSnapshot | null = null;
  private corner: { right: number; top: number } | null = null;
  private placing = false;

  constructor(private readonly host: CompanionHost) {}

  update(value: unknown): void {
    this.snapshot = value === null ? null : parseCompanionSnapshot(value);
    this.sync();
  }

  /** Shown only while the workspace window is not the one in front. */
  sync(): void {
    const main = this.host.main();
    const wanted =
      this.snapshot !== null &&
      main !== null &&
      !main.isDestroyed() &&
      !(main.isFocused() && main.isVisible() && !main.isMinimized());
    if (!wanted) {
      if (this.window && !this.window.isDestroyed()) this.window.hide();
      return;
    }
    const window = this.window ?? this.create();
    if (!this.ready) return;
    void window.webContents
      .executeJavaScript(`window.__render(${JSON.stringify(this.snapshot)})`)
      .catch(() => undefined);
    if (!window.isVisible()) window.showInactive();
  }

  dispose(): void {
    this.snapshot = null;
    const window = this.window;
    this.window = null;
    this.ready = false;
    if (window && !window.isDestroyed()) window.destroy();
  }

  private create(): BrowserWindow {
    const language = this.host.language();
    const label = (source: string) => desktopText(source, language);
    const window = new BrowserWindow({
      width: 372,
      height: 72,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      title: label('友声'),
      webPreferences: {
        partition: 'keeco-companion',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        devTools: false
      }
    });
    this.window = window;
    window.setAlwaysOnTop(true, 'floating');
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.on('moved', () => {
      if (this.placing) return;
      const bounds = window.getBounds();
      this.corner = { right: bounds.x + bounds.width, top: bounds.y };
    });
    window.on('blur', () => this.sync());
    window.once('closed', () => {
      if (this.window === window) {
        this.window = null;
        this.ready = false;
      }
    });
    window.webContents.once('render-process-gone', () => {
      if (!window.isDestroyed()) window.destroy();
    });
    const html = `<!doctype html><html lang="${language}"><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
      <title>${label('友声')}</title><style>${styles}</style><body><div id="root"></div></body></html>`;
    void window
      .loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
      .then(async () => {
        if (window.isDestroyed()) return;
        await window.webContents.executeJavaScript(
          companionPageScript({
            name: label('友声'),
            expand: label('展开友声面板'),
            collapse: label('收起面板'),
            dismiss: label('收起卡片'),
            remark: label('友声回应'),
            move: label('拖动'),
            detail: label('细看'),
            less: label('这类少提醒'),
            muted: label('好，这类提醒这场不再出现'),
            quiet: label('先安静'),
            resume: label('恢复提醒'),
            mark: label('记下这一刻'),
            trail: label('聊到哪了'),
            empty: label('听一会儿之后，这里会列出聊过的话题。'),
            asking: label('正在翻这场的记录…'),
            ask: label('问友声'),
            placeholder: label('直接问，比如：刚才说的截止日期是哪天？'),
            send: label('问'),
            record: label('完整记录'),
            end: label('结束聆听')
          })
        );
        this.ready = true;
        this.sync();
        void this.listen(window);
      })
      .catch(() => {
        if (!window.isDestroyed()) window.destroy();
      });
    return window;
  }

  private async listen(window: BrowserWindow): Promise<void> {
    while (!window.isDestroyed()) {
      let value: unknown;
      try {
        value = await window.webContents.executeJavaScript('window.__next()');
      } catch {
        return;
      }
      const intent = parseIntent(value);
      if (!intent || window.isDestroyed()) continue;
      if (intent.type === 'size') {
        this.place(window, intent.width, intent.height);
        continue;
      }
      if (intent.type === 'open' || intent.type === 'end') this.host.focusMain();
      this.host.intent(intent);
    }
  }

  /** Grows and shrinks from its top-right corner, where the person left it. */
  private place(window: BrowserWindow, width: number, height: number): void {
    const area = screen.getPrimaryDisplay().workArea;
    const corner = (this.corner ??= { right: area.x + area.width - 12, top: area.y + 12 });
    this.placing = true;
    window.setBounds({
      x: Math.round(corner.right - width),
      y: Math.round(corner.top),
      width,
      height
    });
    this.placing = false;
  }
}
