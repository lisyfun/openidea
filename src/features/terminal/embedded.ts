/**
 * Terminal widgets embedded in other views (the `embeddedTerminal` service):
 * an xterm.js instance with the terminal's font, theme and links, whose input
 * and size go to the owner instead of a terminal PTY (a Run console emulating
 * a terminal, an agent sign-in dialog, or AI Agent Shell mode).
 */
import { writeClipboardText } from "@/platform/clipboard";
import { noteCopySource } from "@/platform/clipboardSource";
import { installTerminalDrop } from "./drop";
import { installDomRowCache } from "./domRowCache";
import { installTerminalPaste, pasteIntoTerminal, type TerminalPasteTarget } from "./paste";
import { ImeCommitGate } from "./imeCommit";
import { installImeAnchor } from "./imeAnchor";
import { ownTerminalInput } from "./imeInput";
import type { Terminal, IDisposable } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./xtermInput.css";
import screenCss from "./sessionScreen.css?inline";
import type { EmbeddedTerminal, EmbeddedTerminalOptions } from "@/workbench/contributions";
import { isImeKey } from "@/platform/ime";
import { terminalKeyAction } from "./keys";
import { osc52Text } from "./osc52";
import { useProject } from "@/platform/project";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { workflowSettings, type TerminalSettingsValid } from "@/platform/workflowSettings";
import { OutputGate } from "./outputGate";
import { fitScheduler, settledResize } from "./fit";
import { watchWindowsPty, windowsPtyOptions } from "./windowsPty";
import { LINK_HANDLER, fontFor, openExternal, openFileLink } from "./session";
import { MIN_CONTRAST_RATIO, readLinkColor, readTerminalTheme, remeasureWhenFontsLoad } from "./theme";
import { installLinkHighlights, xtermLinksAt, type LinkHighlightController } from "./linkHighlights";
import { installModifierPathLinks, type ModifierPathLinksController } from "./pathLinks";
import { attachConnectedMeasureCanvases, createXterm } from "./xterm";

export interface InteractiveEmbeddedHandle {
  readonly hasSelection: boolean;
  send(data: string): void;
  copySelection(): boolean;
  clearSelection(): void;
  clear(): void;
}

interface LiveEmbedded {
  links: LinkHighlightController;
  paths: ModifierPathLinksController;
  applySettings: (t: TerminalSettingsValid) => void;
}

const CURSOR: Record<TerminalSettingsValid["cursorShape"], "block" | "underline" | "bar"> = {
  block: "block",
  underline: "underline",
  bar: "bar",
};

const live = new Map<Terminal, LiveEmbedded>();
const interactiveHandles = new Map<string, InteractiveEmbeddedHandle>();
let nextEmbeddedId = 0;

/** Follows a theme change (called with the terminal sessions' own update). */
export function applyThemeToEmbedded() {
  const theme = readTerminalTheme();
  for (const [t, { links, paths }] of live) {
    t.options.theme = theme;
    links.refresh();
    paths.refresh();
  }
}

/** Follows Settings › Tools › Terminal / Editor Font changes on live embedded terminals. */
export function applySettingsToEmbedded() {
  const settings = workflowSettings().terminal;
  for (const { applySettings } of live.values()) {
    applySettings(settings);
  }
}

/** Interactive embedded terminal whose DOM contains `el` (used by `keys.ts`, never sets `terminalFocus`). */
export function embeddedFromElement(el: Element | null): InteractiveEmbeddedHandle | undefined {
  let cur: Node | null = el;
  while (cur) {
    if (cur instanceof Element) {
      const host = cur.closest<HTMLElement>("[data-embedded-terminal]");
      const id = host?.dataset.embeddedTerminal;
      if (id) return interactiveHandles.get(id);
    }
    const root = cur.getRootNode?.();
    cur = root instanceof ShadowRoot ? root.host : null;
  }
  return undefined;
}

export function createEmbeddedTerminal(
  initialHost: HTMLElement | null,
  opts: EmbeddedTerminalOptions,
): EmbeddedTerminal {
  const interactive = opts.interactive === true;
  const detachedHost = interactive || initialHost === null;
  let host: HTMLElement;
  let embeddedId: string | null = null;
  if (detachedHost) {
    const el = document.createElement("div");
    el.className = "openidea-terminal-host";
    el.style.width = "100%";
    el.style.height = "100%";
    if (interactive) {
      embeddedId = String(++nextEmbeddedId);
      el.dataset.embeddedTerminal = embeddedId;
    }
    host = el;
  } else {
    host = initialHost;
  }

  const settings = workflowSettings().terminal;
  const font = fontFor(settings);
  const term = createXterm({
    ...windowsPtyOptions(),
    linkHandler: LINK_HANDLER,
    fontFamily: font.family,
    fontSize: font.size,
    lineHeight: font.lineHeight,
    letterSpacing: font.letterSpacing,
    fontWeight: font.weight,
    fontWeightBold: font.boldWeight,
    cursorBlink: settings.cursorBlink,
    ...(interactive ? { cursorStyle: CURSOR[settings.cursorShape] } : {}),
    cursorWidth: 2,
    cursorInactiveStyle: "outline",
    scrollback: 10_000,
    macOptionIsMeta: settings.optionAsMeta,
    macOptionClickForcesSelection: true,
    ...(interactive ? { rightClickSelectsWord: false, scrollbar: { width: 8 } } : {}),
    drawBoldTextInBrightColors: false,
    minimumContrastRatio: MIN_CONTRAST_RATIO,
    smoothScrollDuration: 0,
    // Same width as the IDE's scrollbars (global.css); the slider is styled to match in xtermInput.css.
    scrollbar: { width: 10 },
    convertEol: false,
    theme: readTerminalTheme(),
  });

  let disposed = false;
  let opened = false;
  let pendingFocus = false;
  let pendingFocusFrom: Element | null = null;
  let fitAttempts = 0;
  let observer: ResizeObserver | null = null;

  const ime = interactive
    ? new ImeCommitGate(() => {
        if (term.textarea) term.textarea.value = "";
      })
    : null;

  const copySelectionSync = (): boolean => {
    const text = term.getSelection();
    if (!text) return false;
    noteCopySource(text, { kind: "terminal", title: opts["aria-label"] ?? "Terminal" });
    void writeClipboardText(text).catch(() => undefined);
    return true;
  };

  const copySelection = async (): Promise<boolean> => {
    const text = term.getSelection();
    if (!text) return false;
    noteCopySource(text, { kind: "terminal", title: opts["aria-label"] ?? "Terminal" });
    try {
      await writeClipboardText(text);
      return true;
    } catch {
      return false;
    }
  };

  term.attachCustomKeyEventHandler((e) => {
    if (isImeKey(e)) return true;
    const action = terminalKeyAction(e, term.hasSelection());
    if (action.kind === "send" && e.key === "Enter") {
      if (e.type === "keydown") term.input(action.data);
    } else if (action.kind === "copy") {
      if (e.type === "keydown") {
        copySelectionSync();
      }
    } else if (action.kind === "paste") {
      // Keep xterm from sending Ctrl+V as ^V; the native paste reaches its textarea.
      return false;
    } else {
      return true;
    }
    e.preventDefault();
    return false;
  });

  const fit = new FitAddon();
  term.loadAddon(fit);
  const linkHighlights = installLinkHighlights(term, readLinkColor);
  const pathLinks = installModifierPathLinks(term, host, {
    cwd: () => opts.cwd ?? useProject.getState().project?.root ?? "",
    color: readLinkColor,
  });

  let lastSize = { cols: term.cols, rows: term.rows };
  const processResize = settledResize((cols, rows) => {
    if (cols === lastSize.cols && rows === lastSize.rows) return;
    lastSize = { cols, rows };
    opts.onResize(cols, rows);
  });

  const disposables: IDisposable[] = [
    watchWindowsPty(term),
    term.onData((d) => {
      if (!ime || ime.accept(d)) opts.onData(d);
    }),
    term.onBinary((d) => opts.onData(d)),
    term.registerLinkProvider({
      provideLinks(y, callback) {
        callback(
          xtermLinksAt(term, y, (l, event) => {
            event.preventDefault();
            if (l.kind === "url") void openExternal(l.url);
            else void openFileLink(l, opts.cwd ?? useProject.getState().project?.root ?? "");
          }),
        );
      },
    }),
  ];

  if (interactive) {
    // The program's own window title (Claude Code, OpenCode, a shell's precmd hook): the
    // owner follows it live instead of showing a fixed name.
    if (opts.onTitle && term.parser?.registerOscHandler) {
      const onTitle = (data: string) => {
        opts.onTitle?.(data);
        return true;
      };
      disposables.push(term.parser.registerOscHandler(0, onTitle), term.parser.registerOscHandler(2, onTitle));
    }
    if (term.parser?.registerOscHandler) {
      disposables.push(
        term.parser.registerOscHandler(52, (data) => {
          if (!workflowSettings().terminal.osc52Clipboard) return true;
          const text = osc52Text(data);
          if (text !== null) {
            noteCopySource(text, { kind: "terminal", title: opts["aria-label"] ?? "Terminal" });
            void writeClipboardText(text).catch(() => undefined);
          }
          return true;
        }),
      );
    }
    if (typeof term.onSelectionChange === "function") {
      disposables.push(
        term.onSelectionChange(() => {
          if (workflowSettings().terminal.copyOnSelection && term.hasSelection()) {
            copySelectionSync();
          }
        }),
      );
    }
  }

  const getPasteTarget = opts.clipboardTarget
    ? (): TerminalPasteTarget | null => {
        if (disposed) return null;
        const raw = opts.clipboardTarget?.();
        if (raw === null || raw === undefined || raw === "") return null;
        const id = typeof raw === "number" ? raw : Number(raw);
        if (!Number.isFinite(id)) return null;
        const remote = useRemote.getState().session;
        return {
          id,
          supported: !remote || remote.commands.includes("term_store_image"),
          remote: !!remote,
          shell: usePlatform.getState().os === "windows" ? "pwsh" : "sh",
          current: () => {
            if (disposed || useRemote.getState().session !== remote) return false;
            const now = opts.clipboardTarget?.();
            return now !== null && now !== undefined && now !== "" && Number(now) === id;
          },
        };
      }
    : undefined;

  const removePaste = installTerminalPaste(host, (text) => pasteIntoTerminal(term, text), getPasteTarget);
  const removeDrop = installTerminalDrop(host, (text) => pasteIntoTerminal(term, text), getPasteTarget);

  const focusStayedHere = (): boolean => {
    const active = document.activeElement;
    if (!active || active === document.body || active === pendingFocusFrom) return true;
    return host.contains(active) || !!host.closest("[data-toolwindow]")?.contains(active);
  };

  const installIme = (screenEl: HTMLElement) => {
    const textarea = term.textarea;
    if (!textarea) return;
    if (usePlatform.getState().os === "macos") {
      disposables.push({ dispose: ownTerminalInput({ host, textarea, send: opts.onData }) });
    } else if (ime) {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.keyCode === 229) ime.begin();
        else ime.keystroke();
      };
      const onInput = (e: InputEvent) => {
        if (e.inputType === "insertFromComposition" || e.inputType === "insertCompositionText") ime.input();
      };
      const onCompositionStart = () => ime.compositionStart();
      const onCompositionEnd = () => ime.finish();
      host.addEventListener("keydown", onKeyDown, true);
      textarea.addEventListener("input", onInput, true);
      textarea.addEventListener("compositionstart", onCompositionStart, true);
      textarea.addEventListener("compositionend", onCompositionEnd);
      disposables.push({
        dispose: () => {
          ime.close();
          host.removeEventListener("keydown", onKeyDown, true);
          textarea.removeEventListener("input", onInput, true);
          textarea.removeEventListener("compositionstart", onCompositionStart, true);
          textarea.removeEventListener("compositionend", onCompositionEnd);
        },
      });
    }
    if (interactive && typeof term.onRender === "function" && typeof term.onCursorMove === "function") {
      disposables.push({ dispose: installImeAnchor({ host: screenEl, term }) });
    }
  };

  const openIfReady = () => {
    if (opened || disposed) return;
    if (detachedHost && (!host.isConnected || host.offsetWidth === 0 || host.offsetHeight === 0)) return;
    let screenEl: HTMLElement = host;
    if (interactive) {
      const root = host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = screenCss;
      const screen = document.createElement("div");
      screen.style.height = "100%";
      root.append(style, screen);
      screenEl = screen;
    }
    term.open(screenEl);
    attachConnectedMeasureCanvases(term);
    installDomRowCache(term);
    opened = true;
    if (opts["aria-label"]) term.textarea?.setAttribute("aria-label", opts["aria-label"]);
    installIme(screenEl);
    remeasureWhenFontsLoad(term, fontFor(workflowSettings().terminal), () => !disposed && live.has(term), scheduleFit);
    if (pendingFocus) {
      pendingFocus = false;
      if (focusStayedHere()) term.focus();
    }
  };

  const fitter = fitScheduler(() => {
    if (disposed || !host.isConnected) return false;
    if (host.offsetWidth === 0 || host.offsetHeight === 0) {
      if (detachedHost && fitAttempts++ < 20) scheduleFit();
      return false;
    }
    openIfReady();
    if (!opened) return false;
    const dims = fit.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) {
      if (detachedHost && fitAttempts++ < 20) scheduleFit();
      return false;
    }
    fitAttempts = 0;
    if (dims.cols !== term.cols || dims.rows !== term.rows) term.resize(dims.cols, dims.rows);
    processResize.resized(dims.cols, dims.rows);
  });

  const scheduleFit = () => {
    processResize.cancel();
    fitter.schedule();
  };

  if (interactive && typeof window !== "undefined") {
    // The pane's ResizeObserver can miss a window the webview only lays out again when it is
    // unoccluded, leaving the grid sized for the pane it had before; fit on the window's own
    // signals too.
    const onWindowResize = () => scheduleFit();
    const onVisibility = () => {
      if (document.visibilityState === "visible") scheduleFit();
    };
    window.addEventListener("resize", onWindowResize);
    document.addEventListener("visibilitychange", onVisibility);
    disposables.push({
      dispose: () => {
        window.removeEventListener("resize", onWindowResize);
        document.removeEventListener("visibilitychange", onVisibility);
      },
    });
  }

  const applySettings = (t: TerminalSettingsValid) => {
    const nextFont = fontFor(t);
    const o = term.options;
    if (o.fontFamily !== nextFont.family) {
      o.fontFamily = nextFont.family;
      if (opened) remeasureWhenFontsLoad(term, nextFont, () => !disposed && live.has(term), scheduleFit);
    }
    if (o.fontSize !== nextFont.size) o.fontSize = nextFont.size;
    if (o.lineHeight !== nextFont.lineHeight) o.lineHeight = nextFont.lineHeight;
    if (o.letterSpacing !== nextFont.letterSpacing) o.letterSpacing = nextFont.letterSpacing;
    if (o.fontWeight !== nextFont.weight) o.fontWeight = nextFont.weight;
    if (o.fontWeightBold !== nextFont.boldWeight) o.fontWeightBold = nextFont.boldWeight;
    if (interactive) o.cursorStyle = CURSOR[t.cursorShape];
    o.cursorBlink = t.cursorBlink;
    o.macOptionIsMeta = t.optionAsMeta;
    linkHighlights.refresh();
    pathLinks.refresh();
    scheduleFit();
  };

  live.set(term, { links: linkHighlights, paths: pathLinks, applySettings });

  // Max FPS paces Run console and Shell mode output (#5897), and a hidden window paints slowly.
  const gate = new OutputGate({
    maxFps: () => workflowSettings().terminal.maxFps,
    hidden: () => typeof document !== "undefined" && document.hidden,
    write: (data) => term.write(data),
  });

  const clear = () => {
    gate.clear();
    if (interactive && typeof term.clear === "function") term.clear();
    else term.reset();
  };

  if (embeddedId) {
    interactiveHandles.set(embeddedId, {
      get hasSelection() {
        return term.hasSelection();
      },
      send(data) {
        if (typeof term.scrollToBottom === "function") term.scrollToBottom();
        opts.onData(data);
      },
      copySelection: copySelectionSync,
      clearSelection() {
        term.clearSelection();
      },
      clear,
    });
  }

  const attach = (container: HTMLElement) => {
    if (disposed) return;
    if (detachedHost && host.parentElement !== container) {
      container.appendChild(host);
    }
    observer?.disconnect();
    observer = new ResizeObserver(() => {
      fitAttempts = 0;
      scheduleFit();
    });
    observer.observe(detachedHost ? container : host);
    fitAttempts = 0;
    scheduleFit();
    if (opened && term.rows > 0 && typeof term.refresh === "function") {
      term.refresh(0, term.rows - 1);
    }
  };

  const detach = (container?: HTMLElement) => {
    observer?.disconnect();
    observer = null;
    fitter.cancel();
    processResize.cancel();
    pendingFocus = false;
    if (detachedHost && (!container || host.parentElement === container)) {
      host.remove();
    }
  };

  if (!detachedHost) {
    openIfReady();
    observer = new ResizeObserver(scheduleFit);
    observer.observe(host);
    scheduleFit();
  } else if (initialHost) {
    attach(initialHost);
  }

  // The owner learns the initial size even when it matches xterm's default.
  queueMicrotask(() => {
    if (!disposed) opts.onResize(term.cols, term.rows);
  });

  return {
    get cols() {
      return term.cols;
    },
    get rows() {
      return term.rows;
    },
    write: (data) => gate.push(data),
    clear,
    focus: () => {
      if (disposed) return;
      if (detachedHost && (!opened || !term.textarea)) {
        pendingFocus = true;
        pendingFocusFrom = document.activeElement;
        scheduleFit();
        return;
      }
      pendingFocus = false;
      term.focus();
    },
    fit: () => fitter.flush(),
    attach,
    detach,
    scrollToBottom: () => term.scrollToBottom(),
    hasSelection: () => term.hasSelection(),
    copySelection,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      pendingFocus = false;
      if (embeddedId) interactiveHandles.delete(embeddedId);
      gate.clear();
      gate.dispose();
      fitter.cancel();
      processResize.cancel();
      observer?.disconnect();
      observer = null;
      removePaste();
      removeDrop();
      for (const d of disposables) d.dispose();
      const controllers = live.get(term);
      controllers?.links.dispose();
      controllers?.paths.dispose();
      live.delete(term);
      term.dispose();
      if (detachedHost) host.remove();
    },
  };
}
