/**
 * Shell Mode's page: launches interactive AI agent CLIs and shells. Each session
 * opens as an editor tab in the main window (`AgentShellEditor`); this page only
 * lists the live ones and focuses their tab.
 */
import clsx from "clsx";
import { useMemo, useRef, useState } from "react";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { Button, EmptyState, Icon, IconButton, Menu, Spinner, T, tooltipAttrs, type MenuItem } from "@/ui";
import { useAgentSettings } from "@/platform/agentSettings";
import { providerIcon, SHELL_PAGE, shellIcon } from "./model";
import { closeShellSession, createShellSession, selectShellSession, useAgentShell } from "./shellSessions";
import { useAgents } from "./store";
import styles from "./AgentShell.module.css";

export function AgentShellView() {
  const tx = useTx();
  const sessions = useAgentShell((s) => s.sessions);
  const providers = useAgents((s) => s.providers);
  const settings = useAgentSettings();
  const [menuOpen, setMenuOpen] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);

  const launchMenuItems = useMemo<MenuItem[]>(() => {
    const installed = providers.filter((p) => p.installed);
    const items: MenuItem[] = [];
    for (const p of installed) {
      items.push({
        kind: "item",
        id: `agent:${p.id}`,
        label: p.name,
        verbatim: true,
        icon: providerIcon(p.id),
        run: () => {
          createShellSession({ providerId: p.id, command: null, label: p.name });
        },
      });
    }
    if (settings.shellCommand) {
      items.push({
        kind: "item",
        id: "custom-command",
        label: settings.shellCommand,
        verbatim: true,
        icon: "terminal",
        run: () => {
          createShellSession({
            providerId: null,
            command: settings.shellCommand,
            args: settings.shellArgs,
          });
        },
      });
    }
    items.push({
      kind: "item",
      id: "system-shell",
      label: "System Shell",
      icon: "terminal",
      run: () => {
        createShellSession({ providerId: "system", command: null, args: [], label: tx("System Shell") });
      },
    });
    items.push({ kind: "separator" });
    items.push({
      kind: "item",
      id: "shell-settings",
      label: "Shell Mode Settings…",
      icon: "settings",
      run: () => void executeAction("file.settings", SHELL_PAGE),
    });
    return items;
  }, [providers, settings.shellCommand, settings.shellArgs, tx]);

  return (
    <div className={styles.shell} data-testid="agent-shell-view">
      <div className={styles.tabBar}>
        <span className={styles.launcherTitle}>
          <T>Agent shell sessions</T>
        </span>
        <div className={styles.tabActions}>
          <IconButton
            ref={addRef}
            size="small"
            icon="plus"
            title="New Shell Session"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          />
          <Menu
            open={menuOpen}
            onClose={() => setMenuOpen(false)}
            anchor={addRef}
            items={launchMenuItems}
            placement="bottom-end"
            aria-label={tx("New Shell Session")}
          />
        </div>
      </div>

      {sessions.length === 0 ? (
        <EmptyState
          icon="terminal"
          title="No active shell sessions"
          actions={
            <div className={styles.emptyActions}>
              <Button size="small" variant="primary" onClick={() => createShellSession()}>
                <T>New Shell Session</T>
              </Button>
              <Button
                size="small"
                onClick={() =>
                  createShellSession({ providerId: "system", command: null, args: [], label: tx("System Shell") })
                }
              >
                <T>Open System Shell</T>
              </Button>
            </div>
          }
        />
      ) : (
        <div className={styles.list} role="list" aria-label={tx("Agent shell sessions")}>
          {sessions.map((session) => {
            const tooltip = session.program ? `${session.label} (${session.program})` : session.label;
            return (
              <div key={session.id} className={styles.sessionRow} role="listitem" data-session-id={session.id}>
                <button
                  type="button"
                  className={styles.sessionSelect}
                  title={tooltip}
                  onClick={() => selectShellSession(session.id)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      closeShellSession(session.id);
                    }
                  }}
                >
                  {session.status === "starting" ? <Spinner size={12} /> : <Icon name={shellIcon(session)} size={14} />}
                  <span className={styles.tabLabel}>{session.label}</span>
                  {session.program && <span className={styles.sessionProgram}>{session.program}</span>}
                  {session.status === "exited" && (
                    <span
                      className={clsx(styles.tabStatusDot, styles.statusExited)}
                      aria-label={tx("Exited")}
                      title={
                        session.exitCode == null
                          ? tx("Process exited")
                          : tx`Process exited with code ${session.exitCode}`
                      }
                    />
                  )}
                  {session.status === "error" && (
                    <span
                      className={clsx(styles.tabStatusDot, styles.statusError)}
                      aria-label={tx("Error")}
                      title={session.error ?? undefined}
                    />
                  )}
                </button>
                <button
                  type="button"
                  className={styles.tabClose}
                  aria-label={tx("Close Shell Tab")}
                  {...tooltipAttrs(tx("Close Shell Tab"), undefined, true)}
                  onClick={() => closeShellSession(session.id)}
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
