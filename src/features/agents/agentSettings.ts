/** Settings › Agents, with the defaults filled in. */
import { useMemo } from "react";
import { create } from "zustand";
import type { AgentSettings, AgentViewMode } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { noteLocalSettingsWrite, useProject } from "@/platform/project";

export type ResolvedAgentSettings = Required<AgentSettings>;

export const AGENT_SETTINGS_DEFAULTS: ResolvedAgentSettings = {
  viewMode: "chat",
  shellAgent: "",
  shellCommand: "",
  shellArgs: [],
  showContextUsage: true,
  showWorkTime: true,
  showUsageLimits: true,
  showCost: false,
  smoothText: true,
  fitWindowWidth: false,
  dictationButton: true,
  readAloudVoice: "",
  readAloudSpeed: "normal",
  readRepliesAloud: false,
  chatUseUiFont: true,
  chatFontFamily: "Inter",
  chatFontFallback: "",
  chatFontSize: 13,
  codeUseDefaultFont: true,
  codeFontFamily: "JetBrains Mono",
  codeFontFallback: "",
  codeFontSize: 13,
  thinking: "auto",
  toolCalls: "grouped",
  expandToolOutput: false,
  sendWith: "enter",
  whileRunning: "queue",
  newTaskApprovals: "bypass",
  networkRetryWindow: "1h",
  resumeInterrupted: "ask",
  confirmTerminateOnClose: true,
  defaults: {},
  mcpServers: {},
  mcpRegistryUrl: "",
  skills: {},
  memory: {
    providers: {},
  },
  plugins: {
    marketplaces: [],
    entries: {},
  },
  automations: {
    autoStartService: false,
    keepAliveInBackground: true,
    keepRemoteDaemonAlive: true,
    preventSleep: "ac",
    misfirePolicy: "runOnce",
    autoCleanWorktrees: true,
    maxDirtyWorktrees: 5,
  },
  swarm: { machines: {}, memberModels: {} },
};

export function resolveAgentSettings(s: AgentSettings | null | undefined): ResolvedAgentSettings {
  const set = Object.fromEntries(Object.entries(s ?? {}).filter(([, v]) => v !== undefined && v !== null));
  return {
    ...AGENT_SETTINGS_DEFAULTS,
    ...set,
    automations: {
      ...AGENT_SETTINGS_DEFAULTS.automations,
      ...Object.fromEntries(Object.entries(s?.automations ?? {}).filter(([, v]) => v !== undefined && v !== null)),
    },
  };
}

/**
 * Local view-mode override so toggling Chat ↔ Shell updates only the Agents tool window
 * synchronously without replacing `useProject.settings` (which would re-apply keymaps,
 * appearance CSS variables and 80+ project subscribers).
 */
const useViewModeOverride = create<{ mode: AgentViewMode | null }>(() => ({ mode: null }));
let viewModeWriteSeq = 0;

useProject.subscribe((state, prev) => {
  if (state.settings !== prev.settings && useViewModeOverride.getState().mode !== null) {
    useViewModeOverride.setState({ mode: null });
  }
});

export function currentAgentViewMode(): AgentViewMode {
  return useViewModeOverride.getState().mode ?? useProject.getState().settings?.agents?.viewMode ?? "chat";
}

export function useAgentSettings(): ResolvedAgentSettings {
  const s = useProject((p) => p.settings?.agents);
  const viewModeOverride = useViewModeOverride((v) => v.mode);
  return useMemo(() => {
    const resolved = resolveAgentSettings(s);
    return viewModeOverride ? { ...resolved, viewMode: viewModeOverride } : resolved;
  }, [s, viewModeOverride]);
}

/** Switches the Agents tool window between Chat Mode and Shell Mode (Settings › Agents › Shell Mode). */
export async function setAgentViewMode(mode: AgentViewMode): Promise<void> {
  const prev = useViewModeOverride.getState().mode;
  const seq = ++viewModeWriteSeq;
  useViewModeOverride.setState({ mode });
  noteLocalSettingsWrite("agents.viewMode");
  try {
    await call(commands.settingsSet("global", "agents.viewMode", JSON.stringify(mode)));
  } catch (error) {
    if (viewModeWriteSeq === seq) {
      useViewModeOverride.setState({ mode: prev });
    }
    throw error;
  }
}
