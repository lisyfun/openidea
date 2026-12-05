import { describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { attachConnectedMeasureCanvases, createXterm } from "./xterm";

it("keeps the cursor, emoji and following text in the expected cells", async () => {
  const term = createXterm({});
  try {
    await new Promise<void>((resolve) => term.write("abc\u{1f424} |", resolve));
    const buffer = term.buffer.active;
    const line = buffer.getLine(buffer.cursorY)!;
    expect(line.getCell(3)?.getWidth()).toBe(2);
    expect(line.getCell(4)?.getWidth()).toBe(0);
    expect(line.getCell(5)?.getChars()).toBe(" ");
    expect(line.getCell(6)?.getChars()).toBe("|");
    expect(buffer.cursorX).toBe(7);
  } finally {
    term.dispose();
  }
});

describe("attachConnectedMeasureCanvases", () => {
  it("replaces detached measure canvases with hidden connected canvases and remeasures", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const createdContexts: Array<{ font: string; measureText: ReturnType<typeof vi.fn> }> = [];
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => {
      const ctx = {
        font: "",
        measureText: vi.fn(() => ({ width: 7.6, fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 3 })),
      };
      createdContexts.push(ctx);
      return ctx as unknown as CanvasRenderingContext2D;
    });

    const strategy = { _canvas: { detached: true }, _ctx: { font: "13px CaskaydiaCove" } };
    const cacheEntries = [
      { _canvas: { detached: true }, _ctx: { font: "400 13px CaskaydiaCove" } },
      { _canvas: { detached: true }, _ctx: { font: "700 13px CaskaydiaCove" } },
    ];
    const measure = vi.fn();
    const clear = vi.fn();
    const setDefaultSpacing = vi.fn();
    const fakeTerm = {
      element: el,
      _core: {
        _charSizeService: { _measureStrategy: strategy, measure },
        _renderService: {
          _renderer: {
            value: {
              _widthCache: { _canvasElements: cacheEntries, clear },
              _setDefaultSpacing: setDefaultSpacing,
            },
          },
        },
      },
    } as unknown as Terminal;

    try {
      attachConnectedMeasureCanvases(fakeTerm);

      expect(strategy._canvas).toBeInstanceOf(HTMLCanvasElement);
      expect((strategy._canvas as unknown as HTMLCanvasElement).isConnected).toBe(true);
      expect((strategy._canvas as unknown as HTMLCanvasElement).hidden).toBe(true);
      expect(cacheEntries[0]!._canvas).toBeInstanceOf(HTMLCanvasElement);
      expect((cacheEntries[0]!._ctx as unknown as { font: string }).font).toBe("400 13px CaskaydiaCove");
      expect((cacheEntries[1]!._ctx as unknown as { font: string }).font).toBe("700 13px CaskaydiaCove");
      expect(clear).toHaveBeenCalledTimes(1);
      expect(measure).toHaveBeenCalledTimes(1);
      expect(setDefaultSpacing).toHaveBeenCalledTimes(1);

      // Idempotent once connected canvases are installed.
      attachConnectedMeasureCanvases(fakeTerm);
      expect(createdContexts).toHaveLength(3);
      expect(measure).toHaveBeenCalledTimes(1);
    } finally {
      getContextSpy.mockRestore();
      el.remove();
    }
  });

  it("leaves canvases untouched when 2d context is unavailable", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const originalCanvas = { detached: true };
    const strategy = { _canvas: originalCanvas, _ctx: { font: "13px CaskaydiaCove" } };
    const measure = vi.fn();
    const fakeTerm = {
      element: el,
      _core: { _charSizeService: { _measureStrategy: strategy, measure } },
    } as unknown as Terminal;

    try {
      attachConnectedMeasureCanvases(fakeTerm);
      expect(strategy._canvas).toBe(originalCanvas);
      expect(el.childElementCount).toBe(0);
      expect(measure).not.toHaveBeenCalled();
    } finally {
      getContextSpy.mockRestore();
      el.remove();
    }
  });
});
