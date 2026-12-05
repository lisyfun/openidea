import { afterEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { EditorShownProvider } from "@/workbench/contributions";
import { AgentShellEditor } from "./AgentShellEditor";
import { shellInput, useAgentShell, type AgentShellSession } from "./shellSessions";

function session(overrides: Partial<AgentShellSession> = {}): AgentShellSession {
  return {
    id: "s1",
    terminalId: null,
    agent: "system",
    providerId: "system",
    command: null,
    baseArgs: [],
    args: [],
    providerSessionId: null,
    used: false,
    cwd: null,
    label: "System Shell",
    program: "/bin/zsh",
    status: "running",
    exitCode: null,
    error: null,
    ...overrides,
  };
}

function renderEditor(id = "s1") {
  return render(
    <EditorShownProvider value={true}>
      <AgentShellEditor input={shellInput(id)} />
    </EditorShownProvider>,
  );
}

afterEach(() => {
  useAgentShell.setState({ sessions: [], activeId: null });
});

describe("AgentShellEditor", () => {
  it("shows the session's terminal viewport", () => {
    useAgentShell.setState({ sessions: [session()], activeId: "s1" });
    renderEditor();
    expect(screen.getByTestId("agent-shell-viewport")).toBeTruthy();
    expect(screen.queryByTestId("agent-shell-exited")).toBeNull();
  });

  it("offers restart and close once the process exits", () => {
    useAgentShell.setState({ sessions: [session({ status: "exited", exitCode: 0 })], activeId: "s1" });
    renderEditor();
    expect(screen.getByTestId("agent-shell-exited")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restart" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("says so when the session behind the tab is gone", () => {
    renderEditor();
    expect(screen.getByText("No active shell sessions")).toBeTruthy();
  });
});
