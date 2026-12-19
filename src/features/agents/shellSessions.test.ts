import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTerminalEvent, ExternalSession } from "@/bindings";
import { useProject } from "@/platform/project";
import { useAgents } from "./store";
import {
  attachShellContainer,
  closeShellSession,
  createShellSession,
  detachShellContainer,
  disposeAllShellSessions,
  refreshProviderSessionId,
  restartShellSession,
  selectShellSession,
  sendShellInput,
  shellInput,
  shellRuntimeTerminal,
  syncShellProject,
  useAgentShell,
} from "./shellSessions";

const editor = vi.hoisted(() => ({
  openInput: vi.fn(async () => {}),
  closeInput: vi.fn(async () => true),
}));

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  externalSessions: vi.fn(async (): Promise<ExternalSession[]> => []),
  termWrite: vi.fn(async () => {}),
  termResize: vi.fn(async () => {}),
  termKill: vi.fn(async () => {}),
  factoryOpts: null as null | { onTitle?: (title: string) => void },
}));
const { spawn, externalSessions, termWrite, termResize, termKill } = mocks;

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  const forward =
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      fn(...args);
  return {
    ...actual,
    call: (promise: unknown) => promise,
    commands: {
      ...actual.commands,
      agentTerminalSpawn: forward(mocks.spawn),
      agentExternalSessions: forward(mocks.externalSessions),
      termWrite: forward(mocks.termWrite),
      termResize: forward(mocks.termResize),
      termKill: forward(mocks.termKill),
    },
  };
});

const terminal = vi.hoisted(() => ({
  write: vi.fn(),
  clear: vi.fn(),
  focus: vi.fn(),
  fit: vi.fn(),
  dispose: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  cols: 80,
  rows: 24,
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  embeddedTerminal: () => async (_host: unknown, opts: unknown) => {
    mocks.factoryOpts = opts as typeof mocks.factoryOpts;
    return terminal;
  },
  maybeEditorService: () => editor,
}));

function settings(agents: Record<string, unknown>) {
  useProject.setState({ settings: { agents } as never });
}

beforeEach(() => {
  spawn.mockReset();
  externalSessions.mockReset();
  externalSessions.mockResolvedValue([]);
  editor.openInput.mockClear();
  editor.closeInput.mockClear();
  termWrite.mockClear();
  termResize.mockClear();
  termKill.mockClear();
  mocks.factoryOpts = null;
  localStorage.clear();
  for (const fn of Object.values(terminal)) if (typeof fn === "function") fn.mockClear();
  useAgents.setState({ providers: [] });
  useProject.setState({ settings: null, project: null });
});

afterEach(() => {
  disposeAllShellSessions();
  useProject.setState({ settings: null, project: null });
});

describe("agent shell sessions", () => {
  it("launches the default agent CLI with configured extra arguments", async () => {
    settings({ shellAgent: "claude", shellArgs: ["--model", "sonnet"] });
    spawn.mockResolvedValue({ id: 7, program: "/usr/local/bin/claude", cwd: "/w", label: "Claude Code" });

    const id = createShellSession();
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    expect(spawn).toHaveBeenCalledWith(null, null, ["--model", "sonnet"], null, 80, 24, expect.anything());

    const session = useAgentShell.getState().sessions[0]!;
    expect(session.id).toBe(id);
    expect(session.terminalId).toBe(7);
    expect(session.label).toBe("Claude Code");
    expect(shellRuntimeTerminal(id)).toBe(terminal);
  });

  it("streams output into the live terminal and marks an exit", async () => {
    settings({ shellAgent: "system" });
    let emit: ((event: AgentTerminalEvent) => void) | undefined;
    spawn.mockImplementation(async (...args: unknown[]) => {
      const channel = args[6] as { onmessage: (e: AgentTerminalEvent) => void };
      emit = (e) => channel.onmessage(e);
      return { id: 9, program: "/bin/zsh", cwd: "/w", label: "System Shell" };
    });

    createShellSession();
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    emit!({ type: "output", data: "hello\n" });
    expect(terminal.write).toHaveBeenCalledWith("hello\n");
    emit!({ type: "exited", code: 0 });
    expect(useAgentShell.getState().sessions[0]).toMatchObject({ terminalId: null, status: "exited", exitCode: 0 });
  });

  it("opens each session as an editor tab and preserves it across attach/detach", async () => {
    settings({ shellAgent: "system" });
    spawn.mockResolvedValue({ id: 4, program: "/bin/zsh", cwd: "/w", label: "System Shell" });

    const first = createShellSession();
    await vi.waitFor(() => expect(useAgentShell.getState().sessions).toHaveLength(1));
    expect(editor.openInput).toHaveBeenCalledWith(shellInput(first), { focus: true });

    const host = document.createElement("div");
    attachShellContainer(first, host);
    expect(terminal.attach).toHaveBeenCalledWith(host);
    detachShellContainer(first, host);
    expect(terminal.detach).toHaveBeenCalledWith(host);
    expect(terminal.dispose).not.toHaveBeenCalled();

    selectShellSession(first);
    expect(useAgentShell.getState().activeId).toBe(first);
  });

  it("kills the PTY on close and restarts with a new generation", async () => {
    settings({ shellAgent: "system" });
    spawn.mockResolvedValue({ id: 5, program: "/bin/zsh", cwd: "/w", label: "System Shell" });

    const id = createShellSession();
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));

    restartShellSession(id);
    expect(termKill).toHaveBeenCalledWith(5);
    expect(terminal.clear).toHaveBeenCalled();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));

    closeShellSession(id);
    expect(termKill).toHaveBeenCalledTimes(2);
    expect(useAgentShell.getState().sessions).toEqual([]);
    expect(useAgentShell.getState().activeId).toBeNull();
    expect(terminal.dispose).toHaveBeenCalled();
  });

  it("names the session after the title its CLI sets", async () => {
    settings({ shellAgent: "system" });
    spawn.mockResolvedValue({ id: 71, program: "/usr/local/bin/claude", cwd: "/w", label: "Claude Code" });

    createShellSession({ providerId: "claude", command: null, args: [] });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));

    mocks.factoryOpts!.onTitle!("◐ Fix the shell gap");
    expect(useAgentShell.getState().sessions[0]?.label).toBe("Fix the shell gap");

    // A spinner frame or an empty title does not rename anything.
    mocks.factoryOpts!.onTitle!("\u0000  ");
    expect(useAgentShell.getState().sessions[0]?.label).toBe("Fix the shell gap");
  });

  it("falls back to the project root when the session's directory is gone", async () => {
    settings({ shellAgent: "system" });
    spawn.mockRejectedValueOnce(new Error("working directory does not exist: /gone"));
    spawn.mockResolvedValueOnce({ id: 41, program: "/bin/zsh", cwd: "/w", label: "System Shell" });

    createShellSession({ providerId: "system", command: null, args: [], cwd: "/gone" });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    expect(spawn.mock.calls[1]![3]).toBeNull();
    expect(useAgentShell.getState().sessions[0]?.cwd).toBeNull();
  });

  it("resumes the exact session once its transcript is matched", async () => {
    useProject.setState({ project: { root: "/w" } as never });
    syncShellProject("/w");
    spawn.mockResolvedValue({ id: 61, program: "/usr/local/bin/claude", cwd: "/w", label: "Claude Code" });
    externalSessions.mockResolvedValue([
      {
        provider: "claude",
        sessionId: "abc-123",
        title: "Earlier work",
        cwd: "/w",
        updatedMs: Date.now(),
        createdMs: Date.now(),
        inUse: true,
        forkable: false,
      },
    ]);

    const id = createShellSession({ providerId: "claude", command: null, args: ["--model", "sonnet"] });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    expect(await refreshProviderSessionId(id)).toBe(true);
    expect(useAgentShell.getState().sessions[0]?.providerSessionId).toBe("abc-123");
    // The transcript's own title names the session, as it does for a chat task.
    expect(useAgentShell.getState().sessions[0]?.label).toBe("Earlier work");

    syncShellProject(null);
    syncShellProject("/w");

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(spawn.mock.calls[1]![2]).toEqual(["--model", "sonnet", "--resume", "abc-123"]);
  });

  it("does not claim a transcript that ran elsewhere", async () => {
    useProject.setState({ project: { root: "/w" } as never });
    syncShellProject("/w");
    spawn.mockResolvedValue({ id: 62, program: "/usr/local/bin/claude", cwd: "/w", label: "Claude Code" });
    externalSessions.mockResolvedValue([
      {
        provider: "claude",
        sessionId: "elsewhere",
        title: "Other project",
        cwd: "/other",
        updatedMs: Date.now(),
        createdMs: Date.now(),
        inUse: true,
        forkable: false,
      },
    ]);

    const id = createShellSession({ providerId: "claude", command: null, args: [] });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    expect(await refreshProviderSessionId(id)).toBe(false);
    expect(useAgentShell.getState().sessions[0]?.providerSessionId).toBeNull();
  });

  it("reopens a project's sessions and continues the agent conversation", async () => {
    useProject.setState({ project: { root: "/w" } as never });
    syncShellProject("/w");
    spawn.mockResolvedValue({ id: 11, program: "/usr/local/bin/claude", cwd: "/w", label: "Claude Code" });

    const id = createShellSession({ providerId: "claude", command: null, args: ["--model", "sonnet"] });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    sendShellInput(id, "hello\r");

    // Leaving the project saves its sessions; opening it again relaunches them.
    syncShellProject(null);
    expect(spawn).toHaveBeenCalledTimes(1);
    syncShellProject("/w");

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(spawn.mock.calls[1]![2]).toEqual(["--model", "sonnet", "--continue"]);
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    expect(useAgentShell.getState().sessions[0]).toMatchObject({ agent: "claude", label: "Claude Code" });
  });

  it("reopens a shell that was never used without resuming anything", async () => {
    useProject.setState({ project: { root: "/w" } as never });
    syncShellProject("/w");
    spawn.mockResolvedValue({ id: 13, program: "/usr/local/bin/claude", cwd: "/w", label: "Claude Code" });

    createShellSession({ providerId: "claude", command: null, args: ["--model", "sonnet"] });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));

    syncShellProject(null);
    syncShellProject("/w");

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(spawn.mock.calls[1]![2]).toEqual(["--model", "sonnet"]);
    expect(useAgentShell.getState().sessions[0]?.used).toBe(false);
  });

  it("does not add a continue flag the user already passed", async () => {
    useProject.setState({ project: { root: "/w" } as never });
    syncShellProject("/w");
    spawn.mockResolvedValue({ id: 12, program: "/usr/local/bin/claude", cwd: "/w", label: "Claude Code" });

    createShellSession({ providerId: "claude", command: null, args: ["--continue"] });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));

    syncShellProject(null);
    syncShellProject("/w");

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(spawn.mock.calls[1]![2]).toEqual(["--continue"]);
  });

  it("keeps each project's sessions to itself", async () => {
    useProject.setState({ project: { root: "/a" } as never });
    syncShellProject("/a");
    spawn.mockResolvedValue({ id: 21, program: "/bin/zsh", cwd: "/a", label: "System Shell" });

    createShellSession({ providerId: "system", command: null, args: [] });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));

    syncShellProject("/b");
    expect(useAgentShell.getState().sessions).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(1);

    syncShellProject("/a");
    expect(useAgentShell.getState().sessions).toHaveLength(1);
  });

  it("does not restore a session deleted from the list", async () => {
    useProject.setState({ project: { root: "/w" } as never });
    syncShellProject("/w");
    spawn.mockResolvedValue({ id: 31, program: "/bin/zsh", cwd: "/w", label: "System Shell" });

    const id = createShellSession({ providerId: "system", command: null, args: [] });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    closeShellSession(id);

    syncShellProject(null);
    syncShellProject("/w");
    expect(useAgentShell.getState().sessions).toEqual([]);
  });

  it("updates a claimed session's title when its transcript title changes and ignores generic OSC resets", async () => {
    useProject.setState({ project: { root: "/w" } as never });
    syncShellProject("/w");
    spawn.mockResolvedValue({ id: 42, program: "/usr/local/bin/claude", cwd: "/w", label: "Claude Code" });
    externalSessions.mockResolvedValueOnce([
      {
        provider: "claude",
        sessionId: "sess-1",
        title: "Fix shell gap",
        cwd: "/w",
        updatedMs: Date.now(),
        createdMs: Date.now(),
        inUse: true,
        forkable: false,
      },
    ]);

    const id = createShellSession({ providerId: "claude", command: null, args: [] });
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    expect(await refreshProviderSessionId(id)).toBe(true);
    expect(useAgentShell.getState().sessions[0]?.label).toBe("Fix shell gap");

    // A generic OSC title from the CLI does not clobber the conversation title.
    mocks.factoryOpts!.onTitle!("✳ Claude Code");
    expect(useAgentShell.getState().sessions[0]?.label).toBe("Fix shell gap");

    // Once the transcript updates to a new topic, refreshing updates the session title too.
    externalSessions.mockResolvedValueOnce([
      {
        provider: "claude",
        sessionId: "sess-1",
        title: "Refactor terminal sizing",
        cwd: "/w",
        updatedMs: Date.now(),
        createdMs: Date.now(),
        inUse: true,
        forkable: false,
      },
    ]);
    await refreshProviderSessionId(id);
    expect(useAgentShell.getState().sessions[0]?.label).toBe("Refactor terminal sizing");

    // Restoring the project keeps the conversation title instead of resetting to "Claude Code".
    syncShellProject(null);
    syncShellProject("/w");
    await vi.waitFor(() => expect(useAgentShell.getState().sessions[0]?.status).toBe("running"));
    expect(useAgentShell.getState().sessions[0]?.label).toBe("Refactor terminal sizing");
  });
});
