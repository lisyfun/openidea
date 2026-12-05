import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SettingsFormContext, type SettingsForm } from "@/workbench/contributions";
import { AgentShellSettingsPage, formatShellArgs, parseShellArgs } from "./AgentShellSettingsPage";

describe("agent shell arguments", () => {
  it("splits quoted and unquoted CLI arguments", () => {
    expect(parseShellArgs(`--model "claude sonnet" --verbose 'a b'`)).toEqual({
      args: ["--model", "claude sonnet", "--verbose", "a b"],
      error: null,
    });
    expect(parseShellArgs("   ")).toEqual({ args: [], error: null });
  });

  it("reports an unterminated quote instead of guessing", () => {
    expect(parseShellArgs(`--model "claude`).args).toEqual(["--model"]);
    expect(parseShellArgs(`--model "claude`).error).toBe("Close the quoted argument before applying.");
  });

  it("round-trips arguments that need quoting", () => {
    const args = ["--model", "claude sonnet", "it's", "--path=/tmp/a b"];
    expect(parseShellArgs(formatShellArgs(args))).toEqual({ args, error: null });
  });
});

function formWith(values: Map<string, unknown>): SettingsForm & { set: ReturnType<typeof vi.fn> } {
  const set = vi.fn((key: string, value: unknown) => {
    values.set(key, value);
  });
  return {
    apply: async () => true,
    scope: "global",
    useValue: (key) => values.get(key),
    set,
    setMapEntry: () => {},
    useExternal: (_key, base) => ({
      value: base,
      current: base,
      set: () => {},
      saving: false,
    }),
  };
}

function renderPage(agents: Record<string, unknown>) {
  const values = new Map<string, unknown>(Object.entries(agents));
  const form = formWith(values);
  render(
    <SettingsFormContext.Provider value={form}>
      <AgentShellSettingsPage providers={[]} />
    </SettingsFormContext.Provider>,
  );
  return form;
}

describe("Agent Shell Mode settings page", () => {
  it("edits the default view mode", async () => {
    const form = renderPage({ viewMode: "chat", shellAgent: "", shellCommand: "", shellArgs: [] });
    expect(screen.getByTestId("agent-shell-settings-page")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Default Mode" }));
    fireEvent.click(await screen.findByRole("option", { name: "Shell Mode" }));
    expect(form.set).toHaveBeenCalledWith("agents.viewMode", "shell");
  });

  it("stages a custom command and parsed extra arguments", () => {
    const form = renderPage({ viewMode: "chat", shellAgent: "", shellCommand: "", shellArgs: [] });
    fireEvent.change(screen.getByLabelText("Custom Command"), { target: { value: "/usr/local/bin/claude" } });
    expect(form.set).toHaveBeenCalledWith("agents.shellCommand", "/usr/local/bin/claude");

    fireEvent.change(screen.getByLabelText("Extra Arguments"), {
      target: { value: `--model "claude sonnet"` },
    });
    expect(form.set).toHaveBeenCalledWith("agents.shellArgs", ["--model", "claude sonnet"]);
  });

  it("keeps an unterminated argument quoted until it is closed", () => {
    const form = renderPage({ viewMode: "chat", shellAgent: "", shellCommand: "", shellArgs: [] });
    fireEvent.change(screen.getByLabelText("Extra Arguments"), { target: { value: `--model "claude` } });
    expect(form.set).not.toHaveBeenCalledWith("agents.shellArgs", expect.anything());
    expect(screen.getByRole("alert").textContent).toBe("Close the quoted argument before applying.");
  });
});
