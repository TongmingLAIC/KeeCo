import { Button } from '@keeco/components/basic';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Maximize } from 'lucide-react';
import {
  Excalidraw,
  restoreElements,
  CaptureUpdateAction,
  viewportCoordsToSceneCoords
} from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, AppState, BinaryFiles } from '@excalidraw/excalidraw/types';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import '@excalidraw/excalidraw/index.css';
import {
  objectBody,
  stickyFills,
  type BoardObject,
  type BoardBatch,
  type Whiteboard
} from '../model';
import {
  bodyFromShape,
  sceneFromObjects,
  entityForShape,
  isLabel,
  type DrawingTool
} from './engine-shapes';
export type { DrawingTool } from './engine-shapes';

function loadScene(objects: readonly BoardObject[], files?: BinaryFiles) {
  const scene = sceneFromObjects(objects, files);
  return {
    ...scene,
    elements: restoreElements(scene.elements, null, {
      refreshDimensions: false,
      repairBindings: true
    })
  };
}
function brushCursor(color: string, width: number) {
  const size = Math.min(32, Math.max(12, Math.round(width + 4))),
    center = size / 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${center}" cy="${center}" r="${center - 1}" fill="white" stroke="#777"/><circle cx="${center}" cy="${center}" r="${center - 2.5}" fill="${color}"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${center} ${center}, default`;
}
interface Props {
  objects: BoardObject[];
  selected: string[];
  onSelect: (ids: string[]) => void;
  tool: DrawingTool;
  color: string;
  lineWidth: number;
  busy: boolean;
  commit: (batch: Omit<BoardBatch, 'key'>) => Promise<Whiteboard>;
  onInteracting: (active: boolean) => void;
  onEdit: (id: string) => void;
  onError: (message: string) => void;
}
const engineTool = (tool: DrawingTool): Exclude<AppState['activeTool']['type'], 'custom'> =>
  tool === 'stroke'
    ? 'freedraw'
    : tool === 'erase'
      ? 'eraser'
      : tool === 'select' || tool === 'text'
        ? 'selection'
        : tool === 'hand'
          ? 'hand'
          : tool === 'ellipse'
            ? 'ellipse'
            : tool === 'diamond'
              ? 'diamond'
              : tool === 'arrow'
                ? 'arrow'
                : 'rectangle';
const fingerprint = (elements: readonly ExcalidrawElement[]) =>
  JSON.stringify(
    elements
      .filter((e) => !isLabel(e))
      .map((e) => [
        e.id,
        e.isDeleted,
        e.x,
        e.y,
        e.width,
        e.height,
        e.angle,
        e.strokeColor,
        e.backgroundColor,
        e.strokeWidth,
        e.locked,
        'points' in e ? e.points : null,
        'pressures' in e ? e.pressures : null,
        'originalText' in e ? e.originalText : null
      ])
  );
const uiOptions = {
  canvasActions: {
    changeViewBackgroundColor: false,
    clearCanvas: false,
    export: false as const,
    loadScene: false,
    saveToActiveFile: false,
    saveAsImage: false,
    toggleTheme: false
  },
  tools: { image: false },
  welcomeScreen: false
};

export function WhiteboardCanvas(props: Props) {
  const latest = useRef(props);
  latest.current = props;
  const [api, setApi] = useState<ExcalidrawImperativeAPI>();
  const [pending, setPending] = useState(false),
    [zoom, setZoom] = useState(1),
    [count, setCount] = useState(props.objects.length);
  const [initial] = useState(() => ({
    elements: loadScene(props.objects).elements,
    appState: {
      scrollX: 40,
      scrollY: 40,
      currentItemStrokeColor: props.color,
      currentItemStrokeWidth: props.lineWidth / 4.25,
      currentItemRoughness: 0,
      currentItemFontFamily: 2 as const,
      currentItemFillStyle: 'solid' as const,
      viewBackgroundColor: '#ffffff',
      activeTool: {
        type: 'freedraw' as const,
        locked: true,
        lastActiveTool: null,
        customType: null
      }
    }
  }));
  const seen = useRef(fingerprint(initial.elements)),
    baseline = useRef(props.objects);
  const normalized = useRef(new Map<string, string>());
  const selectedSnapshot = useRef('');
  const dirty = useRef(false),
    failed = useRef(false),
    saving = useRef(false),
    pointing = useRef(false),
    mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scheduleRef = useRef<() => void>(() => {});
  const hydrateRef = useRef<(objects: BoardObject[]) => void>(() => {});

  const hydrate = useCallback(
    (objects: BoardObject[]) => {
      if (!api) return;
      const scene = loadScene(objects, api.getFiles());
      baseline.current = objects;
      normalized.current = new Map(
        scene.elements
          .filter((e) => !isLabel(e))
          .map((e) => [e.id, JSON.stringify(bodyFromShape(e, entityForShape(e, objects)))])
      );
      seen.current = fingerprint(scene.elements);
      selectedSnapshot.current = latest.current.selected
        .filter((id) => objects.some((o) => o.id === id))
        .sort()
        .join(',');
      if (scene.files.length) api.addFiles(scene.files);
      api.updateScene({
        elements: scene.elements,
        captureUpdate: CaptureUpdateAction.NEVER,
        appState: {
          selectedElementIds: Object.fromEntries(
            latest.current.selected
              .filter((id) => objects.some((o) => o.id === id))
              .map((id) => [id, true])
          )
        }
      });
      api.history.clear();
      setCount(objects.length);
    },
    [api]
  );
  hydrateRef.current = hydrate;
  const flush = useCallback(async () => {
    if (
      !api ||
      !mounted.current ||
      saving.current ||
      failed.current ||
      pointing.current ||
      !dirty.current
    )
      return;
    const state = api.getAppState();
    if (state.editingTextElement || state.resizingElement) return;
    const batch: Omit<BoardBatch, 'key'> = { creates: [], updates: [], deletes: [], reads: [] };
    try {
      const elements = api.getSceneElements().filter((e) => !isLabel(e));
      for (const element of elements) {
        if (element.angle !== 0) throw Error('当前白板不支持旋转，对象已恢复。');
        const original = entityForShape(element, baseline.current);
        const body = bodyFromShape(element, original, latest.current.tool);
        if (original) {
          if (normalized.current.get(element.id) !== JSON.stringify(body))
            batch.updates.push({ id: original.id, version: original.version, body });
        } else batch.creates.push({ ref: `drawn${batch.creates.length}`, body });
      }
      for (const original of baseline.current)
        if (!elements.some((e) => e.id === original.id))
          batch.deletes.push({ id: original.id, version: original.version });
      if (!batch.creates.length && !batch.updates.length && !batch.deletes.length) {
        dirty.current = false;
        latest.current.onInteracting(false);
        return;
      }
      saving.current = true;
      setPending(true);
      const next = await latest.current.commit(batch);
      if (!mounted.current) return;
      dirty.current = false;
      hydrateRef.current(next.objects);
    } catch (error) {
      if (!mounted.current) return;
      if (saving.current) failed.current = true;
      else {
        dirty.current = false;
        hydrateRef.current(baseline.current);
      }
      latest.current.onError(error instanceof Error ? error.message : '白板未保存，请重试。');
    } finally {
      saving.current = false;
      if (mounted.current) {
        setPending(false);
        latest.current.onInteracting(false);
      }
    }
  }, [api]);
  const schedule = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), 32);
  }, [flush]);
  scheduleRef.current = schedule;
  useEffect(() => {
    mounted.current = true;
    const finish = () => {
      pointing.current = false;
      scheduleRef.current();
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
    };
  }, []);
  useEffect(() => {
    if (!api) return;
    if (failed.current && !props.busy) {
      failed.current = false;
      dirty.current = false;
    }
    if (!saving.current && !dirty.current && !pointing.current) hydrate(props.objects);
  }, [api, hydrate, props.objects, props.busy]);
  useEffect(() => {
    if (!api || pending || props.busy) return;
    if (api.getAppState().activeTool.type !== engineTool(props.tool))
      api.setActiveTool({ type: engineTool(props.tool), locked: true });
    api.updateScene({
      captureUpdate: CaptureUpdateAction.NEVER,
      appState: {
        currentItemStrokeColor: props.color,
        currentItemBackgroundColor: props.tool === 'sticky' ? stickyFills.yellow : 'transparent',
        currentItemStrokeWidth: props.tool === 'stroke' ? props.lineWidth / 4.25 : props.lineWidth,
        currentItemRoughness: 0,
        currentItemFillStyle: 'solid',
        currentItemStrokeStyle: props.tool === 'frame' ? 'dashed' : 'solid'
      }
    });
  }, [api, props.tool, props.color, props.lineWidth, props.busy, pending]);
  useEffect(() => {
    if (!api || saving.current || pointing.current) return;
    const ids = Object.keys(api.getAppState().selectedElementIds)
      .filter((id) => api.getAppState().selectedElementIds[id])
      .sort();
    const desired = [...props.selected].sort().join(',');
    selectedSnapshot.current = desired;
    if (ids.join(',') !== desired)
      api.updateScene({
        captureUpdate: CaptureUpdateAction.NEVER,
        appState: { selectedElementIds: Object.fromEntries(props.selected.map((id) => [id, true])) }
      });
  }, [api, props.selected]);
  const onChange = useCallback((elements: readonly ExcalidrawElement[], state: AppState) => {
    const alive = elements.filter((e) => !e.isDeleted);
    setZoom(state.zoom.value);
    setCount(alive.filter((e) => !isLabel(e)).length);
    const ids = [
      ...new Set(
        alive
          .filter((e) => state.selectedElementIds[e.id])
          .flatMap((e) => {
            const object = entityForShape(e, baseline.current);
            return object ? [object.id] : [];
          })
      )
    ];
    const selectedKey = [...ids].sort().join(',');
    if (selectedKey !== selectedSnapshot.current) {
      selectedSnapshot.current = selectedKey;
      latest.current.onSelect(ids);
    }
    const next = fingerprint(alive);
    if (next !== seen.current) {
      seen.current = next;
      if (!saving.current && !failed.current) {
        dirty.current = true;
        latest.current.onInteracting(true);
        scheduleRef.current();
      }
    }
  }, []);
  const createText = async (x: number, y: number) => {
    if (saving.current || props.busy) return;
    saving.current = true;
    setPending(true);
    props.onInteracting(true);
    try {
      const next = await props.commit({
        creates: [
          {
            ref: 'text',
            body: objectBody.parse({
              kind: 'text',
              x,
              y,
              width: 180,
              height: 80,
              stroke: props.color,
              lineWidth: props.lineWidth
            })
          }
        ],
        updates: [],
        deletes: [],
        reads: []
      });
      if (mounted.current) hydrateRef.current(next.objects);
    } catch (error) {
      props.onError(error instanceof Error ? error.message : '文字未保存，请重试。');
    } finally {
      saving.current = false;
      if (mounted.current) {
        setPending(false);
        props.onInteracting(false);
      }
    }
  };
  const resizeZoom = (factor: number) => {
    if (!api) return;
    const state = api.getAppState();
    api.updateScene({
      captureUpdate: CaptureUpdateAction.NEVER,
      appState: {
        zoom: {
          value: Math.max(0.1, Math.min(8, state.zoom.value * factor)) as AppState['zoom']['value']
        }
      }
    });
  };
  return (
    <div
      className="wb-canvas-wrap wb-engine"
      role="application"
      aria-label="无限白板"
      data-engine="excalidraw"
      data-tool={props.tool}
      data-object-count={count}
      style={
        { '--wb-dot-cursor': brushCursor(props.color, props.lineWidth * zoom) } as CSSProperties
      }
      onContextMenuCapture={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onKeyDownCapture={(e) => {
        if ((e.target as HTMLElement).matches('input,textarea,[contenteditable]')) return;
        if (e.key === 'Enter' && props.selected[0]) {
          e.preventDefault();
          props.onEdit(props.selected[0]);
        }
        // Keep document commands with the host. Only native navigation and nudging pass through.
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' '].includes(e.key))
          e.stopPropagation();
      }}
      onDoubleClickCapture={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (props.tool === 'select' && api) {
          const p = viewportCoordsToSceneCoords(e, api.getAppState());
          const hit = [...props.objects]
            .reverse()
            .find((o) => p.x >= o.x && p.x <= o.x + o.width && p.y >= o.y && p.y <= o.y + o.height);
          if (hit) props.onEdit(hit.id);
        }
      }}
      onPointerDownCapture={(e) => {
        if (!(e.target instanceof HTMLCanvasElement)) return;
        if (pending || props.busy) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (props.tool === 'text' && api) {
          e.preventDefault();
          e.stopPropagation();
          const p = viewportCoordsToSceneCoords(e, api.getAppState());
          void createText(p.x, p.y);
        }
      }}
    >
      <Excalidraw
        excalidrawAPI={setApi}
        initialData={initial}
        onChange={onChange}
        onPointerDown={() => {
          pointing.current = true;
        }}
        onPointerUp={() => {
          pointing.current = false;
          schedule();
        }}
        theme="light"
        langCode="zh-CN"
        gridModeEnabled={false}
        zenModeEnabled
        viewModeEnabled={pending || props.busy}
        UIOptions={uiOptions}
        handleKeyboardGlobally={false}
        onPaste={() => false}
        autoFocus={false}
      />
      <div className="wb-viewport">
        <Button onClick={() => resizeZoom(1 / 1.2)} aria-label="缩小">
          −
        </Button>
        <span>{Math.round(zoom * 100)}%</span>
        <Button onClick={() => resizeZoom(1.2)} aria-label="放大">
          ＋
        </Button>
        <Button
          onClick={() => api?.scrollToContent(undefined, { fitToViewport: true, animate: false })}
          aria-label="适应内容"
          title="适应内容"
        >
          <Maximize size={15} />
        </Button>
      </div>
    </div>
  );
}
