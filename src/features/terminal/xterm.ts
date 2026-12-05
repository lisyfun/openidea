import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type ITerminalInitOnlyOptions, type ITerminalOptions } from "@xterm/xterm";

export function createXterm(options: ITerminalOptions & ITerminalInitOnlyOptions): Terminal {
  const term = new Terminal({ ...options, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  return term;
}

interface MeasureCanvasHolder {
  _canvas?: unknown;
  _ctx?: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
}

interface XtermCoreInternals {
  _charSizeService?: {
    _measureStrategy?: MeasureCanvasHolder;
    measure?(): void;
  };
  _renderService?: {
    _renderer?: {
      value?: {
        _widthCache?: {
          _canvasElements?: MeasureCanvasHolder[];
          clear?(): void;
        };
        _setDefaultSpacing?(): void;
      };
    };
  };
}

/**
 * Replaces xterm 6's detached `OffscreenCanvas` measurement surfaces with hidden canvases
 * connected to `term.element`. In macOS WKWebView, detached canvases cannot resolve
 * user-installed fonts (`~/Library/Fonts`) and fall back to `ui-monospace` while the DOM
 * renderer draws the real font, leaving `FitAddon` with fewer columns than fit the pane.
 */
export function attachConnectedMeasureCanvases(term: Terminal): void {
  const el = term.element;
  const core = (term as unknown as { _core?: XtermCoreInternals })._core;
  if (!el || !core) return;

  const makeCanvas = (width: number, height: number) => {
    const canvas = el.ownerDocument.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.hidden = true;
    canvas.setAttribute("aria-hidden", "true");
    el.appendChild(canvas);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      canvas.remove();
      return null;
    }
    return { canvas, ctx };
  };

  let replaced = false;
  const charSize = core._charSizeService;
  const strategy = charSize?._measureStrategy;
  if (strategy?._ctx && !(strategy._canvas instanceof HTMLCanvasElement && strategy._canvas.isConnected)) {
    const created = makeCanvas(100, 100);
    if (created) {
      const probe = created.ctx.measureText("W");
      if ("width" in probe && "fontBoundingBoxAscent" in probe && "fontBoundingBoxDescent" in probe) {
        strategy._canvas = created.canvas;
        strategy._ctx = created.ctx;
        replaced = true;
      } else {
        created.canvas.remove();
      }
    }
  }

  const renderer = core._renderService?._renderer?.value;
  const widthCache = renderer?._widthCache;
  if (Array.isArray(widthCache?._canvasElements)) {
    let cacheReplaced = false;
    for (const entry of widthCache._canvasElements) {
      if (!entry?._ctx || (entry._canvas instanceof HTMLCanvasElement && entry._canvas.isConnected)) continue;
      const prevFont = entry._ctx.font;
      const created = makeCanvas(1, 1);
      if (!created) continue;
      created.ctx.font = prevFont;
      entry._canvas = created.canvas;
      entry._ctx = created.ctx;
      cacheReplaced = true;
      replaced = true;
    }
    if (cacheReplaced) widthCache.clear?.();
  }

  if (replaced) {
    charSize?.measure?.();
    renderer?._setDefaultSpacing?.();
  }
}
