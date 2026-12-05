import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applySettingsToEmbedded, applyThemeToEmbedded, createEmbeddedTerminal, embeddedFromElement } from "./embedded";
import { installTerminalKeys } from "./keys";
import { registerAction } from "@/platform/actions";
import { clearContext, getContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { commands } from "@/platform/ipc";
import type { ITerminalOptions } from "@xterm/xterm";

const state = vi.hoisted(() => ({
  openCalls: [] as HTMLElement[],
  written: [] as string[],
  cleared: 0,
  resetCount: 0,
  focused: 0,
  refreshed: [] as Array<[number, number]>,
  scrolledToBottom: 0,
  selectionCleared: 0,
  selection: "",
  cols: 100,
  rows: 30,
  lastTerm: null as null | {
    cols: number;
    rows: number;
    options: ITerminalOptions;
    textarea?: HTMLTextAreaElement;
    emitData: (data: string) => void;
  },
  resizeCallback: null as null | (() => void),
  oscHandlers: new Map<number, (data: string) => boolean | void>(),
  loaderRuntime: null as null | Record<string, unknown>,
}));

vi.mock("./loader", () => ({
  terminalRuntime: () => state.loaderRuntime,
  loadTerminalRuntime: async () => state.loaderRuntime,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    unicode = { activeVersion: "6" };
    cols = 80;
    rows = 24;
    options: ITerminalOptions;
    textarea?: HTMLTextAreaElement;
    modes = { bracketedPasteMode: false, showCursor: true };
    buffer = { active: { baseY: 0, viewportY: 0, cursorX: 0, getLine: () => undefined } };
    parser = {
      registerOscHandler: (code: number, handler: (data: string) => boolean | void) => {
        state.oscHandlers.set(code, handler);
        return { dispose() {} };
      },
    };
    private dataListeners: Array<(d: string) => void> = [];
    constructor(options: ITerminalOptions) {
      this.options = { ...options };
      state.lastTerm = {
        get cols() {
          return 80;
        },
        get rows() {
          return 24;
        },
        options: this.options,
        emitData: (d: string) => this.dataListeners.forEach((l) => l(d)),
      };
    }
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    open(host: HTMLElement) {
      state.openCalls.push(host);
      const wrap = document.createElement("div");
      wrap.className = "xterm";
      this.textarea = document.createElement("textarea");
      wrap.append(this.textarea);
      host.append(wrap);
      if (state.lastTerm) state.lastTerm.textarea = this.textarea;
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    write(data: string) {
      state.written.push(data);
    }
    clear() {
      state.cleared++;
    }
    reset() {
      state.resetCount++;
    }
    focus() {
      state.focused++;
      this.textarea?.focus();
    }
    refresh(start: number, end: number) {
      state.refreshed.push([start, end]);
    }
    scrollToBottom() {
      state.scrolledToBottom++;
    }
    hasSelection() {
      return !!state.selection;
    }
    getSelection() {
      return state.selection;
    }
    clearSelection() {
      state.selectionCleared++;
      state.selection = "";
    }
    paste(text: string) {
      this.dataListeners.forEach((l) => l(text));
    }
    input(data: string) {
      this.dataListeners.forEach((l) => l(data));
    }
    onData(cb: (d: string) => void) {
      this.dataListeners.push(cb);
      return { dispose() {} };
    }
    onBinary() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    onSelectionChange() {
      return { dispose() {} };
    }
    onRender() {
      return { dispose() {} };
    }
    onCursorMove() {
      return { dispose() {} };
    }
    registerLinkProvider() {
      return { dispose() {} };
    }
    dispose() {}
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    proposeDimensions() {
      return { cols: state.cols, rows: state.rows };
    }
  },
}));

vi.mock("./linkHighlights", () => ({
  installLinkHighlights: () => ({ refresh: vi.fn(), update: vi.fn(), dispose: vi.fn() }),
  xtermLink: vi.fn(),
}));

vi.mock("./pathLinks", () => ({
  installModifierPathLinks: () => ({ refresh: vi.fn(), dispose: vi.fn() }),
}));

vi.mock("./theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./theme")>();
  return {
    ...actual,
    readTerminalTheme: () => ({ background: "#111111" }),
    readLinkColor: () => "#2266cc",
    remeasureWhenFontsLoad: vi.fn(),
  };
});

function setBox(el: HTMLElement, width: number, height: number) {
  Object.defineProperty(el, "offsetWidth", { configurable: true, get: () => width });
  Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => height });
}

beforeEach(() => {
  state.openCalls = [];
  state.written = [];
  state.cleared = 0;
  state.resetCount = 0;
  state.focused = 0;
  state.refreshed = [];
  state.scrolledToBottom = 0;
  state.selectionCleared = 0;
  state.selection = "";
  state.cols = 100;
  state.rows = 30;
  state.lastTerm = null;
  state.resizeCallback = null;
  state.oscHandlers.clear();
  state.loaderRuntime = {
    sessionFromElement: () => undefined,
    cliSessionFromElement: () => undefined,
    isCliSession: () => false,
    embeddedFromElement,
  };
  usePlatform.setState({ os: "macos", windowsBuildNumber: null });
  useProject.setState({ settings: {} as never });
  clearContext("terminalFocus");
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        state.resizeCallback = cb;
      }
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  useProject.setState({ settings: {} as never });
  clearContext("terminalFocus");
});

describe("interactive embedded terminal", () => {
  it("defers open while unmounted or 0x0, then opens in Shadow DOM and applies pending focus", () => {
    const onResize = vi.fn();
    const term = createEmbeddedTerminal(null, {
      interactive: true,
      "aria-label": "AI Shell",
      onData: vi.fn(),
      onResize,
    });
    try {
      expect(state.openCalls).toHaveLength(0);
      expect(term.cols).toBe(80);
      expect(term.rows).toBe(24);

      const container = document.createElement("div");
      document.body.append(container);
      term.attach!(container);
      const host = container.firstElementChild as HTMLElement;
      expect(host).toBeTruthy();
      expect(host.dataset.embeddedTerminal).toBeTruthy();

      // Still 0x0: must not open xterm yet, focus is queued.
      setBox(host, 0, 0);
      term.focus();
      term.fit();
      expect(state.openCalls).toHaveLength(0);
      expect(state.focused).toBe(0);

      // Once visible with non-zero dimensions, open() runs inside an open ShadowRoot with sessionScreen.css.
      setBox(host, 640, 360);
      term.fit();
      expect(state.openCalls).toHaveLength(1);
      expect(host.shadowRoot).not.toBeNull();
      expect(host.shadowRoot!.querySelector("style")).not.toBeNull();
      expect(host.shadowRoot!.contains(state.openCalls[0]!)).toBe(true);
      expect(state.lastTerm?.textarea?.getAttribute("aria-label")).toBe("AI Shell");
      expect(state.focused).toBe(1);
      expect(term.cols).toBe(100);
      expect(term.rows).toBe(30);
    } finally {
      term.dispose();
    }
  });

  it("preserves xterm across attach/detach cycles and guards stale container detach", () => {
    const containerA = document.createElement("div");
    const containerB = document.createElement("div");
    document.body.append(containerA, containerB);

    const term = createEmbeddedTerminal(containerA, {
      interactive: true,
      onData: vi.fn(),
      onResize: vi.fn(),
    });
    try {
      const host = containerA.firstElementChild as HTMLElement;
      setBox(host, 500, 300);
      term.fit();
      expect(state.openCalls).toHaveLength(1);

      // Detach (e.g. switch Shell -> Chat) keeps xterm alive and accepts output.
      term.detach!(containerA);
      expect(containerA.childElementCount).toBe(0);
      term.write("still running");
      expect(state.written).toEqual(["still running"]);

      // Re-attach into a new container (Chat -> Shell) reuses the same host without re-opening.
      term.attach!(containerB);
      expect(containerB.firstElementChild).toBe(host);
      expect(state.openCalls).toHaveLength(1);
      expect(state.refreshed).toEqual([[0, 29]]);

      // Stale cleanup for containerA must not remove host from containerB.
      term.detach!(containerA);
      expect(containerB.firstElementChild).toBe(host);

      // No-arg detach removes from current parent.
      term.detach!();
      expect(containerB.childElementCount).toBe(0);

      term.scrollToBottom!();
      expect(state.scrolledToBottom).toBe(1);
    } finally {
      term.dispose();
    }
  });

  it("routes interactive shortcuts in keys.ts without setting terminalFocus", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    useKeymap.setState({ preset: "intellij-macos", overrides: {} });

    const focusEditor = vi.fn();
    const commit = vi.fn();
    const closeTerminal = vi.fn();
    const gotoFile = vi.fn();
    const disposeActions = [
      registerAction({ id: "editor.focus", title: "Focus Editor", run: focusEditor }),
      registerAction({ id: "vcs.commit", title: "Commit", run: commit }),
      registerAction({ id: "terminal.closeSession", title: "Close Session", run: closeTerminal }),
      registerAction({ id: "navigate.gotoFile", title: "Go to File", run: gotoFile }),
    ];
    const disposeKeys = installTerminalKeys();
    const disposeDispatcher = installKeyboardDispatcher();

    const container = document.createElement("div");
    document.body.append(container);
    const onData = vi.fn();
    const term = createEmbeddedTerminal(container, {
      interactive: true,
      onData,
      onResize: vi.fn(),
    });
    try {
      const host = container.firstElementChild as HTMLElement;
      setBox(host, 600, 300);
      term.fit();
      const textarea = state.lastTerm!.textarea!;

      // Non-interactive terminals are not registered in embeddedFromElement.
      const plainHost = document.createElement("div");
      document.body.append(plainHost);
      const plain = createEmbeddedTerminal(plainHost, { onData: vi.fn(), onResize: vi.fn() });
      expect(embeddedFromElement(plainHost)).toBeUndefined();
      plain.dispose();

      expect(embeddedFromElement(host)).toBeDefined();
      expect(embeddedFromElement(textarea)).toBeDefined();

      // Escape reaches the CLI instead of focusing the editor.
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(onData).toHaveBeenCalledWith("\x1b");
      expect(focusEditor).not.toHaveBeenCalled();

      // Shift+Enter sends Esc+Return (newline in Claude Code / Codex).
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(onData).toHaveBeenCalledWith("\x1b\r");

      // Ctrl+R sends reverse-search to the CLI.
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "r",
          code: "KeyR",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(onData).toHaveBeenCalledWith("\x12");

      // Cmd+K clears buffer (using term.clear, not term.reset) instead of triggering Commit.
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "k",
          code: "KeyK",
          metaKey: true,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(state.cleared).toBe(1);
      expect(state.resetCount).toBe(0);
      expect(commit).not.toHaveBeenCalled();

      // Cmd+C with selection copies and exposes hasSelection/copySelection.
      state.selection = "agent output";
      expect(term.hasSelection!()).toBe(true);
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "c",
          code: "KeyC",
          metaKey: true,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(writeText).toHaveBeenCalledWith("agent output");
      expect(await term.copySelection!()).toBe(true);

      // Escape with selection clears selection first.
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(state.selectionCleared).toBe(1);

      // Cmd+W must NOT close the bottom Terminal tool window session.
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "w",
          code: "KeyW",
          metaKey: true,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(closeTerminal).not.toHaveBeenCalled();

      // terminalFocus was never set.
      expect(getContext().terminalFocus).toBeFalsy();
    } finally {
      term.dispose();
      expect(embeddedFromElement(container)).toBeUndefined();
      disposeDispatcher();
      disposeKeys();
      disposeActions.forEach((d) => d());
    }
  });

  it("updates font, cursor, and optionAsMeta via applySettingsToEmbedded and theme via applyThemeToEmbedded", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const term = createEmbeddedTerminal(container, {
      interactive: true,
      onData: vi.fn(),
      onResize: vi.fn(),
    });
    try {
      const host = container.firstElementChild as HTMLElement;
      setBox(host, 600, 300);
      term.fit();

      useProject.setState({
        settings: {
          terminal: {
            useEditorFont: false,
            fontFamily: "Fira Code",
            fontSize: 16,
            lineHeight: 1.4,
            cursorShape: "bar",
            cursorBlink: false,
            optionAsMeta: true,
          },
        } as never,
      });
      applySettingsToEmbedded();
      applyThemeToEmbedded();

      expect(state.lastTerm!.options.fontSize).toBe(16);
      expect(state.lastTerm!.options.lineHeight).toBe(1.4);
      expect(state.lastTerm!.options.cursorStyle).toBe("bar");
      expect(state.lastTerm!.options.cursorBlink).toBe(false);
      expect(state.lastTerm!.options.macOptionIsMeta).toBe(true);
      expect(state.lastTerm!.options.theme).toEqual({ background: "#111111" });
    } finally {
      term.dispose();
    }
  });

  it("reports the window title the program in the terminal sets", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const onTitle = vi.fn();
    const term = createEmbeddedTerminal(container, {
      interactive: true,
      onData: vi.fn(),
      onResize: vi.fn(),
      onTitle,
    });
    try {
      const host = container.firstElementChild as HTMLElement;
      setBox(host, 600, 300);
      term.fit();

      expect(state.oscHandlers.get(0)?.("Claude Code")).toBe(true);
      expect(state.oscHandlers.get(2)?.("Fix the shell gap")).toBe(true);
      expect(onTitle.mock.calls).toEqual([["Claude Code"], ["Fix the shell gap"]]);
    } finally {
      term.dispose();
    }
  });

  it("stores pasted clipboard images via clipboardTarget", async () => {
    const storeSpy = vi.spyOn(commands, "termStoreImage").mockResolvedValue({ status: "ok", data: "/tmp/pasted.png" });
    const container = document.createElement("div");
    document.body.append(container);
    const onData = vi.fn();
    const term = createEmbeddedTerminal(container, {
      interactive: true,
      clipboardTarget: () => 42,
      onData,
      onResize: vi.fn(),
    });
    try {
      const host = container.firstElementChild as HTMLElement;
      setBox(host, 600, 300);
      term.fit();

      const png = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: {
          files: [png],
          types: ["Files"],
          getData: () => "",
        },
      });
      host.dispatchEvent(pasteEvent);

      await vi.waitFor(() => expect(storeSpy).toHaveBeenCalledWith(42, expect.any(String), "image/png"));
      await vi.waitFor(() => expect(onData).toHaveBeenCalledWith("'/tmp/pasted.png'"));
    } finally {
      term.dispose();
    }
  });

  it("deduplicates Linux WebKitGTK IME commits in interactive mode", () => {
    usePlatform.setState({ os: "linux", windowsBuildNumber: null });
    const container = document.createElement("div");
    document.body.append(container);
    const onData = vi.fn();
    const term = createEmbeddedTerminal(container, {
      interactive: true,
      onData,
      onResize: vi.fn(),
    });
    try {
      const host = container.firstElementChild as HTMLElement;
      setBox(host, 600, 300);
      term.fit();
      const textarea = state.lastTerm!.textarea!;

      // Simulated WebKitGTK fcitx5 punctuation commit: keyCode 229 + insertFromComposition,
      // followed by two identical xterm emissions. Only the first reaches onData.
      const kd = new KeyboardEvent("keydown", { key: "Process", bubbles: true, composed: true });
      Object.defineProperty(kd, "keyCode", { value: 229 });
      textarea.dispatchEvent(kd);
      textarea.dispatchEvent(
        new InputEvent("input", { inputType: "insertFromComposition", data: "，", bubbles: true }),
      );
      state.lastTerm!.emitData("，");
      state.lastTerm!.emitData("，");
      expect(onData).toHaveBeenCalledTimes(1);
      expect(onData).toHaveBeenCalledWith("，");
    } finally {
      term.dispose();
    }
  });
});
