/**
 * Interactive PTY sessions for AI Agent Shell mode.
 *
 * Live `EmbeddedTerminal` instances and PTY connections live in a module-level map
 * outside React's component tree so switching Chat ↔ Shell, switching between
 * Shell tabs or closing a tab uses `attach` / `detach` without killing the PTY or
 * losing scrollback. Only deleting a session from the Shell Mode list ends its PTY.
 */
import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { AgentTerminalEvent, ExternalSession, TerminalId } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import {
  embeddedTerminal,
  maybeEditorService,
  notifyTabTitlesChanged,
  type EditorInput,
  type EmbeddedTerminal,
} from "@/workbench/contributions";
import { resolveAgentSettings } from "@/platform/agentSettings";
import { AGENT_SHELL_KIND, shellKey } from "./model";
import { useAgents } from "./store";

export interface ShellLaunchSpec {
  /** Provider id (e.g. "claude", "codex"), `"system"` for login shell, or `null` for settings default. */
  providerId: string | null;
  /** Explicit executable / command-line override, or `null` to resolve from provider / settings. */
  command: string | null;
  /** Extra CLI arguments appended when spawning. */
  args: string[];
  /** Optional working directory; `null` uses the open project root. */
  cwd: string | null;
  /** Initial tab label before backend reports the resolved label. */
  label?: string;
}

export interface AgentShellSession {
  id: string;
  terminalId: TerminalId | null;
  /** Provider id the session actually launches (`"system"` for a login shell), fixed at creation. */
  agent: string | null;
  providerId: string | null;
  command: string | null;
  /** Arguments the user (or settings) asked for, without the resume flags this module adds. */
  baseArgs: string[];
  /** Effective arguments this session launches with. */
  args: string[];
  /** Provider-native session id once the CLI's transcript is identified, for exact resume. */
  providerSessionId: string | null;
  /** The user has typed into this session, so there is a conversation worth resuming. */
  used: boolean;
  cwd: string | null;
  label: string;
  program: string | null;
  status: "starting" | "running" | "exited" | "error";
  exitCode: number | null;
  error: string | null;
}

/** Editor input of a session's tab. */
export function shellInput(id: string): EditorInput {
  return { kind: AGENT_SHELL_KIND, key: shellKey(id), data: { sessionId: id } };
}

/** Session id of a shell tab's input; null for anything else. */
export function shellSessionId(input: EditorInput | null | undefined): string | null {
  if (input?.kind !== AGENT_SHELL_KIND) return null;
  const data = input.data as { sessionId?: unknown } | undefined;
  return typeof data?.sessionId === "string" && data.sessionId !== "" ? data.sessionId : null;
}

function openShellTab(id: string) {
  const service = maybeEditorService();
  if (service?.openInput) void service.openInput(shellInput(id), { focus: true }).catch(() => {});
}

function closeShellTab(id: string) {
  const service = maybeEditorService();
  if (service?.closeInput) void service.closeInput(shellKey(id)).catch(() => {});
}

interface AgentShellState {
  sessions: AgentShellSession[];
  activeId: string | null;
}

interface ShellRuntime {
  terminal: EmbeddedTerminal | null;
  terminalPromise: Promise<EmbeddedTerminal> | null;
  attachedHost: HTMLElement | null;
  pendingOutput: string[];
  pendingInput: string;
  flushingInput: boolean;
  size: { cols: number; rows: number };
  generation: number;
  /** When the current CLI process started, for matching its transcript. */
  startedAtMs: number;
  /** Attempts made so far to identify the CLI's session. */
  claimAttempt: number;
  claimTimer: ReturnType<typeof setTimeout> | null;
  /** Debounced transcript title check after the user submits a prompt. */
  titleTimer: ReturnType<typeof setTimeout> | null;
  /** Backend-resolved default label for this session (e.g. "Claude Code"), treated as generic. */
  defaultLabel: string | null;
  /** A restored session whose saved directory is gone retries once at the project root. */
  retriedRoot?: boolean;
  disposed: boolean;
}

// oxlint-disable-next-line no-control-regex
const OSC_COLOR_RESPONSE_RE = /\x1b\]1[012];[^\x07\x1b]*(?:\x07|\x1b\\)/g;

const runtimes = new Map<string, ShellRuntime>();
let nextSessionSeq = 0;

export const useAgentShell = create<AgentShellState>(() => ({
  sessions: [],
  activeId: null,
}));

/**
 * Shell sessions remembered per project: a tab reopens on its session, and an
 * agent CLI relaunches with its provider's continue flag so the conversation
 * comes back. Live scrollback is not kept; the CLI's own transcript is.
 */
const STORAGE_PREFIX = "openidea.agents.shells.v1:";
const MAX_STORED = 16;

interface StoredShellSession {
  id: string;
  agent: string | null;
  providerId: string | null;
  command: string | null;
  baseArgs: string[];
  providerSessionId: string | null;
  used: boolean;
  cwd: string | null;
  label: string;
}

let boundScope: string | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function storageKey(scope: string): string {
  return STORAGE_PREFIX + scope;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Drops the continue flags earlier versions saved as if the user had passed them. */
function stripContinueFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--continue" || arg === "-c") continue;
    if (arg === "resume" && args[i + 1] === "--last") {
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function decodeStored(raw: unknown): StoredShellSession[] {
  if (!raw || typeof raw !== "object") return [];
  const v = raw as Record<string, unknown>;
  if (v.v !== 1 || !Array.isArray(v.sessions)) return [];
  const sessions: StoredShellSession[] = [];
  const ids = new Set<string>();
  for (const item of v.sessions) {
    if (sessions.length >= MAX_STORED) break;
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    if (typeof s.id !== "string" || !s.id || ids.has(s.id)) continue;
    if (typeof s.label !== "string" || !s.label.trim()) continue;
    ids.add(s.id);
    const baseArgs = isStringArray(s.baseArgs) ? s.baseArgs : isStringArray(s.args) ? stripContinueFlags(s.args) : [];
    sessions.push({
      id: s.id,
      agent: typeof s.agent === "string" && s.agent ? s.agent : null,
      providerId: typeof s.providerId === "string" && s.providerId ? s.providerId : null,
      command: typeof s.command === "string" && s.command ? s.command : null,
      baseArgs,
      providerSessionId: typeof s.providerSessionId === "string" && s.providerSessionId ? s.providerSessionId : null,
      used: s.used === true,
      cwd: typeof s.cwd === "string" && s.cwd ? s.cwd : null,
      label: s.label.trim(),
    });
  }
  return sessions;
}

function readStored(scope: string): StoredShellSession[] {
  try {
    return decodeStored(JSON.parse(localStorage.getItem(storageKey(scope)) ?? "null"));
  } catch {
    return [];
  }
}

function writeStored(scope: string, sessions: readonly AgentShellSession[]) {
  const stored = {
    v: 1,
    sessions: sessions.slice(-MAX_STORED).map((s) => ({
      id: s.id,
      agent: s.agent,
      providerId: s.providerId,
      command: s.command,
      baseArgs: s.baseArgs,
      providerSessionId: s.providerSessionId,
      used: s.used,
      cwd: s.cwd,
      label: s.label,
    })),
  };
  try {
    localStorage.setItem(storageKey(scope), JSON.stringify(stored));
  } catch {
    /* storage unavailable or full: the sessions just aren't remembered */
  }
}

function persistNow() {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (boundScope) writeStored(boundScope, useAgentShell.getState().sessions);
}

function schedulePersist() {
  if (!boundScope) return;
  if (persistTimer !== null) clearTimeout(persistTimer);
  persistTimer = setTimeout(persistNow, 300);
}

function getSession(id: string): AgentShellSession | undefined {
  return useAgentShell.getState().sessions.find((s) => s.id === id);
}

function updateSession(id: string, patch: Partial<AgentShellSession>) {
  useAgentShell.setState((state) => {
    const idx = state.sessions.findIndex((s) => s.id === id);
    if (idx < 0) return state;
    const next = state.sessions.slice();
    next[idx] = { ...next[idx]!, ...patch };
    return { sessions: next };
  });
  schedulePersist();
  // The tab strip's label, icon and busy mark come from the session, not the input.
  notifyTabTitlesChanged();
}

/** A name a terminal title can become: one line, without the status glyph the CLI spins. */
const TITLE_MAX_CHARS = 60;
function titleToLabel(raw: string): string | null {
  const text = raw
    .replace(/\p{Cc}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[^\p{L}\p{N}]+/u, "");
  if (!text) return null;
  return text.length > TITLE_MAX_CHARS ? `${text.slice(0, TITLE_MAX_CHARS - 1)}…` : text;
}

/** True when `label` is just the default provider/shell placeholder rather than a conversation title. */
function isGenericLabel(session: AgentShellSession, label: string): boolean {
  const norm = label.trim().toLowerCase();
  if (
    !norm ||
    norm === "shell" ||
    norm === "system shell" ||
    norm === tx("Shell").toLowerCase() ||
    norm === tx("System Shell").toLowerCase()
  ) {
    return true;
  }
  const defaultLabel = runtimes.get(session.id)?.defaultLabel;
  if (defaultLabel && norm === defaultLabel.toLowerCase()) return true;
  if (session.agent && norm === session.agent.toLowerCase()) return true;
  if (session.providerId && norm === session.providerId.toLowerCase()) return true;
  const provider = session.agent ? useAgents.getState().providers.find((p) => p.id === session.agent) : undefined;
  if (provider && norm === provider.name.trim().toLowerCase()) return true;
  if (session.program) {
    const base = session.program.split(/[\\/]/).pop()?.toLowerCase();
    if (base && norm === base) return true;
  }
  return false;
}

/** Names a session after what its CLI says it is doing (OSC 0/2), like a chat task's title. */
function applyShellTitle(id: string, raw: string) {
  const label = titleToLabel(raw);
  const session = getSession(id);
  if (!label || !session || session.label === label) return;
  if (isGenericLabel(session, label) && !isGenericLabel(session, session.label)) return;
  updateSession(id, { label });
}

/** The provider a launch resolves to, mirroring the backend's settings fallback. */
function resolveLaunchAgent(providerId: string | null, command: string | null): string | null {
  if (command?.trim()) return null;
  if (providerId) return providerId;
  const settings = resolveAgentSettings(useProject.getState().settings?.agents);
  if (settings.shellCommand.trim()) return null;
  if (settings.shellAgent === "system") return "system";
  if (settings.shellAgent) return settings.shellAgent;
  return useAgents.getState().providers.find((p) => p.installed)?.id ?? null;
}

/** Resume flags of the CLIs that can continue their last conversation in place. */
const CONTINUE_ARGS: Readonly<Record<string, readonly string[]>> = {
  claude: ["--continue"],
  codex: ["resume", "--last"],
};

/** Exact resume of a named session, per provider CLI. */
const RESUME_ARGS: Readonly<Record<string, (id: string) => string[]>> = {
  claude: (id) => ["--resume", id],
  codex: (id) => ["resume", id],
  copilot: (id) => [`--resume=${id}`],
};

/** Agents whose transcripts this app can read to identify a running session. */
const TRANSCRIPT_AGENTS = new Set(["claude", "codex", "copilot"]);

/** How long after launch to look for the CLI's transcript, then give up (~32 min). */
const CLAIM_DELAYS = [2000, 5000, 15000, 30000, 60000, 120000, 300000, 600000, 1200000, 1800000];

function hasResumeArg(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === "-c" ||
      arg === "--continue" ||
      arg === "-r" ||
      arg === "--resume" ||
      arg === "resume" ||
      arg === "--session" ||
      arg === "--load" ||
      arg === "--restore",
  );
}

/**
 * Flags that bring an agent's conversation back: the exact session when its id
 * is known, else the CLI's continue flag, else none.
 */
function resumeFlagsFor(
  agent: string | null,
  command: string | null,
  providerSessionId: string | null,
  baseArgs: readonly string[],
  used: boolean,
): string[] {
  if (command?.trim() || hasResumeArg(baseArgs)) return [];
  if (agent && providerSessionId) {
    const exact = RESUME_ARGS[agent];
    if (exact) return exact(providerSessionId);
  }
  // A shell the user never typed into has no conversation to continue.
  if (!used) return [];
  const flags = agent ? CONTINUE_ARGS[agent] : undefined;
  return flags ? [...flags] : [];
}

function effectiveArgs(
  agent: string | null,
  command: string | null,
  providerSessionId: string | null,
  baseArgs: readonly string[],
  used: boolean,
): string[] {
  return [...baseArgs, ...resumeFlagsFor(agent, command, providerSessionId, baseArgs, used)];
}

function cwdMatches(sessionCwd: string | null, root: string | null, externalCwd: string | null): boolean {
  if (!externalCwd) return false;
  if (sessionCwd) return externalCwd === sessionCwd;
  if (!root) return false;
  return externalCwd === root || externalCwd.startsWith(root.endsWith("/") ? root : `${root}/`);
}

function clearClaimTimer(runtime: ShellRuntime) {
  if (runtime.claimTimer !== null) {
    clearTimeout(runtime.claimTimer);
    runtime.claimTimer = null;
  }
}

function clearTitleTimer(runtime: ShellRuntime) {
  if (runtime.titleTimer !== null) {
    clearTimeout(runtime.titleTimer);
    runtime.titleTimer = null;
  }
}

const TITLE_REFRESH_DELAY_MS = 2500;

function scheduleTitleRefresh(runtime: ShellRuntime, generation: number) {
  clearTitleTimer(runtime);
  runtime.titleTimer = setTimeout(() => {
    runtime.titleTimer = null;
    if (runtime.disposed || runtime.generation !== generation) return;
    void requestClaimSweep();
  }, TITLE_REFRESH_DELAY_MS);
}

/**
 * Matches every running agent shell to its transcript on disk, records the
 * provider's session id (so restoring a session resumes that exact conversation),
 * and keeps already-claimed sessions' titles in sync with their transcript.
 */
async function claimPendingSessions() {
  const running = useAgentShell
    .getState()
    .sessions.filter((s) => s.agent && TRANSCRIPT_AGENTS.has(s.agent) && s.status === "running");
  if (!running.length || isRemoteWindow()) return;

  let rows: ExternalSession[];
  try {
    rows = await call(commands.agentExternalSessions("project"));
  } catch {
    return;
  }
  const root = useProject.getState().project?.root ?? null;
  const claimed = new Set(
    useAgentShell
      .getState()
      .sessions.map((s) => s.providerSessionId)
      .filter((value): value is string => value !== null),
  );

  for (const session of running) {
    if (!session.providerSessionId) continue;
    const current = getSession(session.id);
    if (!current) continue;
    const match = rows.find((row) => row.provider === current.agent && row.sessionId === current.providerSessionId);
    const title = match ? titleToLabel(match.title) : null;
    if (title && title !== current.label && !isGenericLabel(current, title)) {
      updateSession(current.id, { label: title });
    }
  }

  const pending = running.filter((s) => !s.providerSessionId);
  const ordered = pending
    .map((session) => ({ session, started: runtimes.get(session.id)?.startedAtMs ?? 0 }))
    .sort((a, b) => a.started - b.started);

  for (const { session, started } of ordered) {
    const current = getSession(session.id);
    if (!current) continue;
    const candidates = rows.filter(
      (row) =>
        row.provider === current.agent &&
        row.sessionId !== "" &&
        !claimed.has(row.sessionId) &&
        (row.updatedMs ?? 0) >= started - 5000 &&
        cwdMatches(current.cwd, root, row.cwd),
    );
    if (!candidates.length) continue;
    candidates.sort((a, b) => Math.abs((a.updatedMs ?? 0) - started) - Math.abs((b.updatedMs ?? 0) - started));
    const pick = candidates[0]!;
    claimed.add(pick.sessionId);
    // The transcript's own title names the conversation, as it does for a chat task.
    const title = titleToLabel(pick.title);
    const useTitle = title && (!isGenericLabel(current, title) || isGenericLabel(current, current.label));
    updateSession(current.id, { providerSessionId: pick.sessionId, ...(useTitle ? { label: title } : {}) });
  }
}

let claimSweep: Promise<void> | null = null;

function requestClaimSweep(): Promise<void> {
  if (claimSweep) return claimSweep;
  const run = claimPendingSessions().finally(() => {
    if (claimSweep === run) claimSweep = null;
  });
  claimSweep = run;
  return run;
}

/** Looks up running sessions' transcripts now; true when `id` needs no further lookup. */
export async function refreshProviderSessionId(id: string): Promise<boolean> {
  if (!runtimes.get(id)) return true;
  await requestClaimSweep();
  const session = getSession(id);
  if (!session || session.providerSessionId) return true;
  return !session.agent || !TRANSCRIPT_AGENTS.has(session.agent) || session.status !== "running";
}

function scheduleClaim(id: string, runtime: ShellRuntime, generation: number) {
  clearClaimTimer(runtime);
  const delay = CLAIM_DELAYS[runtime.claimAttempt];
  if (delay === undefined) return;
  runtime.claimAttempt += 1;
  runtime.claimTimer = setTimeout(() => {
    runtime.claimTimer = null;
    void requestClaimSweep().then(() => {
      if (runtime.disposed || runtime.generation !== generation) return;
      const session = getSession(id);
      if (!session) return;
      const settled =
        session.providerSessionId !== null ||
        session.status !== "running" ||
        !session.agent ||
        !TRANSCRIPT_AGENTS.has(session.agent);
      if (!settled) scheduleClaim(id, runtime, generation);
    });
  }, delay);
}

function initialLabel(spec: ShellLaunchSpec): string {
  if (spec.label?.trim()) return spec.label.trim();
  if (spec.command?.trim()) return spec.command.trim().split(/\s+/)[0] ?? tx("Shell");
  if (spec.providerId === "system") return tx("System Shell");
  if (spec.providerId) {
    const found = useAgents.getState().providers.find((p) => p.id === spec.providerId);
    return found?.name ?? spec.providerId;
  }
  const settings = resolveAgentSettings(useProject.getState().settings?.agents);
  if (settings.shellCommand) return settings.shellCommand.split(/\s+/)[0] ?? tx("Shell");
  if (settings.shellAgent === "system") return tx("System Shell");
  if (settings.shellAgent) {
    const found = useAgents.getState().providers.find((p) => p.id === settings.shellAgent);
    return found?.name ?? settings.shellAgent;
  }
  const firstInstalled = useAgents.getState().providers.find((p) => p.installed);
  return firstInstalled?.name ?? tx("Shell");
}

function flushInput(id: string, runtime: ShellRuntime) {
  if (runtime.disposed || runtime.flushingInput || !runtime.pendingInput) return;
  const terminalId = getSession(id)?.terminalId;
  if (terminalId == null) return;
  runtime.flushingInput = true;
  void (async () => {
    try {
      // oxlint-disable-next-line no-await-in-loop -- PTY writes must stay strictly FIFO over async IPC/SSH
      while (!runtime.disposed && runtime.pendingInput) {
        const currentPty = getSession(id)?.terminalId;
        if (currentPty == null) break;
        const chunk = runtime.pendingInput;
        runtime.pendingInput = "";
        // oxlint-disable-next-line no-await-in-loop
        await commands.termWrite(currentPty, chunk).catch(() => {});
      }
    } finally {
      runtime.flushingInput = false;
    }
  })();
}

function enqueueWrite(id: string, rawData: string) {
  const runtime = runtimes.get(id);
  if (!runtime || runtime.disposed) return;
  const data = rawData.replace(OSC_COLOR_RESPONSE_RE, "");
  if (!data) return;
  const session = getSession(id);
  if (session && !session.used) updateSession(id, { used: true });
  runtime.pendingInput += data;
  flushInput(id, runtime);
  if (
    (data.includes("\r") || data.includes("\n")) &&
    session?.agent &&
    TRANSCRIPT_AGENTS.has(session.agent) &&
    session.status === "running"
  ) {
    scheduleTitleRefresh(runtime, runtime.generation);
  }
}

/** Sends input to a session's PTY (the terminal's own keystrokes take this path too). */
export function sendShellInput(id: string, data: string) {
  enqueueWrite(id, data);
}

function handleResize(id: string, cols: number, rows: number) {
  const runtime = runtimes.get(id);
  if (!runtime || runtime.disposed) return;
  if (cols > 0 && rows > 0) {
    runtime.size = { cols, rows };
  }
  const terminalId = getSession(id)?.terminalId;
  if (terminalId != null && cols > 0 && rows > 0) {
    void commands.termResize(terminalId, cols, rows).catch(() => {});
  }
}

async function ensureTerminal(id: string, runtime: ShellRuntime): Promise<EmbeddedTerminal> {
  if (runtime.terminal) return runtime.terminal;
  if (runtime.terminalPromise) return runtime.terminalPromise;

  const factory = embeddedTerminal();
  if (!factory) {
    throw new Error(tx("The terminal is not available in this window."));
  }

  const label = getSession(id)?.label ?? tx("Agent Shell");
  const promise = factory(null, {
    interactive: true,
    "aria-label": label,
    clipboardTarget: () => getSession(id)?.terminalId ?? null,
    onData: (data) => enqueueWrite(id, data),
    onResize: (cols, rows) => handleResize(id, cols, rows),
    // Agent CLIs retitle themselves as they work; follow it like a chat task's name.
    onTitle: (title) => applyShellTitle(id, title),
  });
  runtime.terminalPromise = promise;

  try {
    const instance = await promise;
    if (runtime.disposed) {
      instance.dispose();
      return instance;
    }
    runtime.terminal = instance;
    if (
      typeof instance.cols === "number" &&
      instance.cols > 0 &&
      typeof instance.rows === "number" &&
      instance.rows > 0
    ) {
      runtime.size = { cols: instance.cols, rows: instance.rows };
    }
    if (runtime.attachedHost) {
      instance.attach?.(runtime.attachedHost);
      instance.fit();
      instance.focus();
    }
    for (const chunk of runtime.pendingOutput.splice(0)) {
      instance.write(chunk);
    }
    return instance;
  } catch (e) {
    if (runtime.terminalPromise === promise) runtime.terminalPromise = null;
    throw e;
  }
}

async function spawnIntoRuntime(id: string, runtime: ShellRuntime, generation: number) {
  const session = getSession(id);
  if (!session || runtime.disposed || runtime.generation !== generation) return;

  try {
    await ensureTerminal(id, runtime);
  } catch (e) {
    if (runtime.disposed || runtime.generation !== generation) return;
    updateSession(id, {
      status: "error",
      error: e instanceof Error ? e.message : String(e),
    });
    return;
  }

  if (runtime.disposed || runtime.generation !== generation) return;

  const channel = new Channel<AgentTerminalEvent>();
  channel.onmessage = (event) => {
    if (runtime.disposed || runtime.generation !== generation) return;
    if (event.type === "output") {
      if (runtime.terminal) runtime.terminal.write(event.data);
      else runtime.pendingOutput.push(event.data);
    } else {
      // The CLI has written its transcript by now: identify it before the process is gone.
      void requestClaimSweep();
      updateSession(id, {
        terminalId: null,
        status: "exited",
        exitCode: event.code ?? null,
      });
    }
  };

  runtime.startedAtMs = Date.now();
  try {
    const info = await call(
      commands.agentTerminalSpawn(
        session.providerId,
        session.command,
        session.args,
        session.cwd,
        runtime.size.cols,
        runtime.size.rows,
        channel,
      ),
    );
    if (runtime.disposed || runtime.generation !== generation) {
      void commands.termKill(info.id).catch(() => {});
      return;
    }
    const latest = getSession(id) ?? session;
    const resolvedLabel = info.label?.trim() || null;
    if (resolvedLabel) runtime.defaultLabel = resolvedLabel;
    const nextLabel = resolvedLabel && isGenericLabel(latest, latest.label) ? resolvedLabel : latest.label;
    updateSession(id, {
      terminalId: info.id,
      program: info.program,
      label: nextLabel,
      status: "running",
      exitCode: null,
      error: null,
    });
    flushInput(id, runtime);
    void commands.termResize(info.id, runtime.size.cols, runtime.size.rows).catch(() => {});
    const current = getSession(id);
    if (current?.agent && TRANSCRIPT_AGENTS.has(current.agent) && !current.providerSessionId) {
      scheduleClaim(id, runtime, generation);
    }
    if (runtime.attachedHost) {
      runtime.terminal?.fit();
      runtime.terminal?.focus();
    }
  } catch (e) {
    if (runtime.disposed || runtime.generation !== generation) return;
    const message = e instanceof Error ? e.message : String(e);
    // A saved directory may be gone since the session ran: start at the project root instead.
    if (session.cwd && !runtime.retriedRoot && message.includes("working directory does not exist")) {
      runtime.retriedRoot = true;
      updateSession(id, { cwd: null });
      void spawnIntoRuntime(id, runtime, generation);
      return;
    }
    updateSession(id, {
      terminalId: null,
      status: "error",
      error: message,
    });
  }
}

function newRuntime(): ShellRuntime {
  return {
    terminal: null,
    terminalPromise: null,
    attachedHost: null,
    pendingOutput: [],
    pendingInput: "",
    flushingInput: false,
    size: { cols: 80, rows: 24 },
    generation: 1,
    startedAtMs: 0,
    claimAttempt: 0,
    claimTimer: null,
    titleTimer: null,
    defaultLabel: null,
    disposed: false,
  };
}

/**
 * Creates and launches a new interactive Shell Mode session, making it active.
 * It opens in an editor tab unless `open` is false, as when a split asks only
 * for the input to show.
 */
export function createShellSession(input?: Partial<ShellLaunchSpec>, options: { open?: boolean } = {}): string {
  const settings = resolveAgentSettings(useProject.getState().settings?.agents);
  const explicitTarget = input?.providerId != null || input?.command != null;
  const spec: ShellLaunchSpec = {
    providerId: input?.providerId ?? null,
    command: input?.command ?? null,
    args:
      input?.args !== undefined
        ? [...input.args]
        : !explicitTarget || (input?.command != null && input.command === settings.shellCommand)
          ? [...settings.shellArgs]
          : [],
    cwd: input?.cwd ?? null,
    label: input?.label,
  };

  // Random enough to stay distinct from ids restored from an earlier run.
  const id = `agent-shell-${++nextSessionSeq}-${Date.now().toString(36)}`;
  const session: AgentShellSession = {
    id,
    terminalId: null,
    agent: resolveLaunchAgent(spec.providerId, spec.command),
    providerId: spec.providerId,
    command: spec.command,
    baseArgs: [...spec.args],
    args: [...spec.args],
    providerSessionId: null,
    used: false,
    cwd: spec.cwd,
    label: initialLabel(spec),
    program: null,
    status: "starting",
    exitCode: null,
    error: null,
  };

  const runtime = newRuntime();
  runtimes.set(id, runtime);

  useAgentShell.setState((state) => ({
    sessions: [...state.sessions, session],
    activeId: id,
  }));
  schedulePersist();

  void spawnIntoRuntime(id, runtime, runtime.generation);
  if (options.open !== false) openShellTab(id);
  return id;
}

/** Focuses a session's editor tab (opening it when needed) and its terminal. */
export function selectShellSession(id: string) {
  if (!useAgentShell.getState().sessions.some((s) => s.id === id)) return;
  useAgentShell.setState({ activeId: id });
  openShellTab(id);
  const runtime = runtimes.get(id);
  if (runtime?.terminal && runtime.attachedHost) {
    runtime.terminal.fit();
    runtime.terminal.focus();
  }
}

export function restartShellSession(id: string) {
  const session = getSession(id);
  const runtime = runtimes.get(id);
  if (!session || !runtime || runtime.disposed) return;

  const oldPty = session.terminalId;
  runtime.generation += 1;
  runtime.retriedRoot = false;
  clearClaimTimer(runtime);
  clearTitleTimer(runtime);
  runtime.claimAttempt = 0;
  runtime.pendingInput = "";
  runtime.pendingOutput = [];
  if (oldPty != null) {
    void commands.termKill(oldPty).catch(() => {});
  }
  runtime.terminal?.clear();
  updateSession(id, {
    terminalId: null,
    // A retry resumes the conversation too, exactly when its session is known.
    args: effectiveArgs(session.agent, session.command, session.providerSessionId, session.baseArgs, session.used),
    status: "starting",
    exitCode: null,
    error: null,
  });
  void spawnIntoRuntime(id, runtime, runtime.generation);
}

/**
 * Ends a session: the Shell Mode list's delete. Kills its PTY, forgets it for the project and
 * closes its tab. Closing the tab alone keeps the session running.
 */
export function closeShellSession(id: string) {
  if (disposeShellSession(id)) closeShellTab(id);
}

/** Kills the PTY and forgets the session; false when it was already gone. */
function disposeShellSession(id: string): boolean {
  const session = getSession(id);
  if (!session) return false;
  const runtime = runtimes.get(id);
  if (runtime) {
    runtime.disposed = true;
    runtime.attachedHost = null;
    runtime.pendingInput = "";
    runtime.pendingOutput = [];
    clearClaimTimer(runtime);
    clearTitleTimer(runtime);
    runtimes.delete(id);
    runtime.terminal?.dispose();
  }
  if (session.terminalId != null) {
    void commands.termKill(session.terminalId).catch(() => {});
  }

  useAgentShell.setState((state) => {
    const idx = state.sessions.findIndex((s) => s.id === id);
    if (idx < 0) return state;
    const sessions = state.sessions.filter((s) => s.id !== id);
    const activeId =
      state.activeId === id ? (sessions[Math.min(idx, sessions.length - 1)]?.id ?? null) : state.activeId;
    return { sessions, activeId };
  });
  schedulePersist();
  notifyTabTitlesChanged();
  return true;
}

export function attachShellContainer(id: string, container: HTMLElement) {
  const runtime = runtimes.get(id);
  if (!runtime || runtime.disposed) return;
  runtime.attachedHost = container;
  if (runtime.terminal) {
    runtime.terminal.attach?.(container);
    runtime.terminal.fit();
    runtime.terminal.focus();
  }
}

export function detachShellContainer(id: string, container: HTMLElement) {
  const runtime = runtimes.get(id);
  if (!runtime) return;
  if (runtime.attachedHost === container) {
    runtime.attachedHost = null;
  }
  runtime.terminal?.detach?.(container);
}

export function disposeAllShellSessions() {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  boundScope = null;
  const sessions = useAgentShell.getState().sessions;
  for (const session of sessions) {
    if (session.terminalId != null) {
      void commands.termKill(session.terminalId).catch(() => {});
    }
  }
  for (const runtime of runtimes.values()) {
    runtime.disposed = true;
    runtime.attachedHost = null;
    runtime.pendingInput = "";
    runtime.pendingOutput = [];
    clearClaimTimer(runtime);
    clearTitleTimer(runtime);
    runtime.terminal?.dispose();
  }
  runtimes.clear();
  useAgentShell.setState({ sessions: [], activeId: null });
}

/**
 * Points Shell Mode at a project: the sessions of the project left behind are
 * saved, and the saved ones of the project opened are relaunched. A session
 * that can continue its CLI conversation comes back with it.
 */
export function syncShellProject(scope: string | null) {
  if (scope === boundScope) return;
  persistNow();
  disposeAllShellSessions();
  boundScope = scope;
  if (scope) restoreStored(scope);
}

function restoreStored(scope: string) {
  const stored = readStored(scope);
  if (!stored.length) return;

  const sessions: AgentShellSession[] = [];
  const spawned: string[] = [];
  for (const item of stored) {
    const session: AgentShellSession = {
      id: item.id,
      terminalId: null,
      agent: item.agent,
      providerId: item.providerId,
      command: item.command,
      baseArgs: item.baseArgs,
      args: effectiveArgs(item.agent, item.command, item.providerSessionId, item.baseArgs, item.used),
      providerSessionId: item.providerSessionId,
      used: item.used,
      cwd: item.cwd,
      label: item.label,
      program: null,
      status: "starting",
      exitCode: null,
      error: null,
    };
    sessions.push(session);
    spawned.push(session.id);
    runtimes.set(session.id, newRuntime());
  }

  useAgentShell.setState({ sessions, activeId: sessions.at(-1)?.id ?? null });
  for (const id of spawned) {
    const runtime = runtimes.get(id);
    if (runtime) void spawnIntoRuntime(id, runtime, runtime.generation);
  }
}

/** Exposes the live terminal instance for a session (used by unit tests). */
export function shellRuntimeTerminal(id: string): EmbeddedTerminal | null {
  return runtimes.get(id)?.terminal ?? null;
}
