import type { NativeBrowserPage } from '@keeco/contracts';
import { readHostBridge } from './hostBridge';

type Binding = {
  surface: HTMLElement;
  originalSize: boolean;
  update: (page: NativeBrowserPage | null) => void;
};
type Resource = {
  root: HTMLDivElement;
  overlay: HTMLDivElement;
  guests: Map<string, HTMLElement>;
  binding?: Binding;
  painted?: { rect: DOMRect; insetLeft: number; width: number; height: number };
};
const resources = new Map<string, Resource>();
let root: HTMLElement | undefined;
let animation: number | undefined;
let pages: NativeBrowserPage[] = [];

function resource(id: string): Resource {
  let result = resources.get(id);
  if (!result) {
    const element = document.createElement('div');
    element.className = 'native-browser-viewport ix-surface-browser';
    Object.assign(element.style, {
      position: 'fixed',
      zIndex: '1',
      overflow: 'hidden',
      pointerEvents: 'none',
      left: '0px',
      top: '0',
      width: '1280px',
      height: '800px',
      opacity: '0'
    });
    const overlay = document.createElement('div');
    Object.assign(overlay.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
    element.append(overlay);
    result = { root: element, overlay, guests: new Map() };
    resources.set(id, result);
    root?.append(element);
  }
  return result;
}

function paint() {
  let tracking = false;
  const now = Date.now();
  for (const [id, entry] of resources) {
    const selected = pages.find(
      (page) => page.resourceId === id && page.presented && page.expiresAt > now
    );
    const binding = entry.binding;
    const active = binding && selected && !document.hidden;
    if (active) tracking = true;
    const bounds =
      active && !binding.surface.closest('[hidden], [aria-hidden="true"]')
        ? binding.surface.getBoundingClientRect()
        : undefined;
    const visible = !!bounds && bounds.width > 0 && bounds.height > 0;
    const style = entry.root.style;
    if (visible) {
      const rect = bounds;
      // Keep the existing splitter's hit area above the page without changing
      // its appearance or treating it as a reason to replace the native page.
      let insetLeft = Math.max(0, -rect.left);
      for (const handle of document.querySelectorAll('.keeco-split-handle')) {
        const box = handle.getBoundingClientRect();
        if (
          box.left <= rect.left &&
          box.right > rect.left &&
          box.right < rect.left + 16 &&
          box.bottom > rect.top &&
          box.top < rect.bottom
        )
          insetLeft = Math.max(insetLeft, box.right - rect.left);
      }
      const last = entry.painted;
      if (
        last &&
        last.rect.left === rect.left &&
        last.rect.top === rect.top &&
        last.rect.width === rect.width &&
        last.rect.height === rect.height &&
        last.insetLeft === insetLeft &&
        last.width === innerWidth &&
        last.height === innerHeight
      )
        continue;
      entry.painted = { rect, insetLeft, width: innerWidth, height: innerHeight };
      style.left = rect.left + 'px';
      style.top = rect.top + 'px';
      style.width = rect.width + 'px';
      style.height = rect.height + 'px';
      style.opacity = '1';
      style.clipPath = `inset(${Math.max(0, -rect.top)}px ${Math.max(0, rect.right - innerWidth)}px ${Math.max(0, rect.bottom - innerHeight)}px ${insetLeft}px)`;
    } else {
      delete entry.painted;
      style.opacity = '0';
      style.left = '0px';
    }
    for (const [pageId, guest] of entry.guests) {
      const page = pages.find((candidate) => candidate.id === pageId)!;
      const showing = visible && selected?.id === pageId;
      const scale =
        showing && !page.interactive && !binding?.originalSize
          ? Math.min(bounds!.width / page.width, bounds!.height / page.height)
          : 1;
      Object.assign(guest.style, {
        opacity: showing ? '1' : '0',
        left: showing ? Math.max(0, (bounds!.width - page.width * scale) / 2) + 'px' : '0px',
        width: page.width + 'px',
        height: page.height + 'px',
        transform: `scale(${scale})`,
        pointerEvents: showing && page.interactive ? 'auto' : 'none'
      });
    }
    style.overflow = binding?.originalSize ? 'auto' : 'hidden';
    binding?.update(visible ? selected! : null);
    if (!binding && entry.guests.size === 0) {
      entry.root.remove();
      resources.delete(id);
    }
  }
  if (root && tracking) {
    animation ??= requestAnimationFrame(() => {
      animation = undefined;
      paint();
    });
  } else if (animation !== undefined) {
    cancelAnimationFrame(animation);
    animation = undefined;
  }
}

function receive(next: NativeBrowserPage[]) {
  pages = next;
  const live = new Set(next.map((page) => page.id));
  for (const entry of resources.values()) {
    delete entry.painted;
    for (const [id, guest] of entry.guests) {
      if (!live.has(id)) {
        guest.remove();
        entry.guests.delete(id);
      }
    }
  }
  for (const page of next) {
    const entry = resource(page.resourceId);
    if (entry.guests.has(page.id)) continue;
    const guest = document.createElement('webview');
    guest.setAttribute('partition', page.partition);
    guest.setAttribute('allowpopups', '');
    guest.setAttribute('src', page.src);
    guest.setAttribute('aria-label', '网页');
    guest.dataset.nativePage = page.id;
    Object.assign(guest.style, {
      display: 'flex',
      position: 'absolute',
      top: '0',
      left: '0px',
      width: page.width + 'px',
      height: page.height + 'px',
      border: '0',
      transformOrigin: 'top left',
      opacity: '0'
    });
    // Guests stay attached here for their entire resource lifetime. Moving a
    // <webview> between React panes destroys its Chromium page and login state.
    entry.root.insertBefore(guest, entry.overlay);
    entry.guests.set(page.id, guest);
  }
  paint();
}

/** App lifetime, independently of session/tab component mounts. */
export function mountNativeBrowserPool(container: HTMLElement): () => void {
  const host = readHostBridge()?.nativeBrowser;
  if (host?.kind !== 'webview') return () => {};
  root = container;
  for (const entry of resources.values()) root.append(entry.root);
  let disposed = false;
  let received = false;
  const unsubscribe = host.onPages((next) => {
    received = true;
    if (!disposed) receive(next);
  });
  void host
    .pages()
    .then((next) => {
      if (!disposed && !received) receive(next);
    })
    // Presentation reports a failed host connection in the existing pane.
    .catch(() => {});
  document.addEventListener('visibilitychange', paint);
  paint();
  return () => {
    disposed = true;
    unsubscribe();
    document.removeEventListener('visibilitychange', paint);
    if (animation !== undefined) cancelAnimationFrame(animation);
    animation = undefined;
    for (const entry of resources.values()) entry.root.remove();
    resources.clear();
    pages = [];
    root = undefined;
  };
}

export function bindNativeBrowser(
  resourceId: string,
  surface: HTMLElement,
  update: Binding['update'],
  originalSize = false
) {
  const entry = resource(resourceId);
  const binding = { surface, update, originalSize };
  entry.binding = binding;
  delete entry.painted;
  paint();
  return {
    overlay: entry.overlay,
    release: () => {
      if (entry.binding === binding) {
        delete entry.binding;
        paint();
      }
    }
  };
}
