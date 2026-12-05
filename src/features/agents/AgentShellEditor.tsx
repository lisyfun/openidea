/** One Shell Mode session as an editor-area tab: its terminal, exit bar and recovery actions. */
import { useLayoutEffect, useRef } from "react";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { usePaneShown, type EditorInput } from "@/workbench/contributions";
import { Button, EmptyState, Icon, T } from "@/ui";
import { REGISTRY_PAGE, SHELL_PAGE } from "./model";
import {
  attachShellContainer,
  closeShellSession,
  createShellSession,
  detachShellContainer,
  restartShellSession,
  shellSessionId,
  useAgentShell,
} from "./shellSessions";
import styles from "./AgentShell.module.css";

function exitStatusLabel(exitCode: number | null, tx: ReturnType<typeof useTx>): string {
  if (exitCode === 0) return tx("Process exited (0)");
  if (exitCode != null) return tx`Process exited with code ${exitCode}`;
  return tx("Process exited");
}

function ShellViewport({ sessionId, shown }: { sessionId: string; shown: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);

  // Hidden tabs stay unattached; the PTY keeps running and the xterm keeps its scrollback.
  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el || !shown) return;
    attachShellContainer(sessionId, el);
    return () => {
      detachShellContainer(sessionId, el);
    };
  }, [sessionId, shown]);

  return <div ref={hostRef} className={styles.viewport} data-testid="agent-shell-viewport" />;
}

export function AgentShellEditor({ input }: { input: EditorInput }) {
  const tx = useTx();
  const shown = usePaneShown();
  const id = shellSessionId(input);
  const session = useAgentShell((s) => (id ? (s.sessions.find((x) => x.id === id) ?? null) : null));

  if (!id || !session) {
    return <EmptyState icon="terminal" title="No active shell sessions" />;
  }

  if (session.status === "error") {
    return (
      <EmptyState
        icon="warning"
        title="Cannot start shell session"
        actions={
          <div className={styles.emptyActions}>
            <Button size="small" variant="primary" onClick={() => restartShellSession(session.id)}>
              <T>Retry</T>
            </Button>
            <Button
              size="small"
              onClick={() =>
                createShellSession({ providerId: "system", command: null, args: [], label: tx("System Shell") })
              }
            >
              <T>Open System Shell</T>
            </Button>
            <Button size="small" onClick={() => void executeAction("file.settings", REGISTRY_PAGE)}>
              <T>Agent Setup</T>
            </Button>
            <Button size="small" onClick={() => void executeAction("file.settings", SHELL_PAGE)}>
              <T>Shell Mode Settings</T>
            </Button>
          </div>
        }
      >
        {session.error}
      </EmptyState>
    );
  }

  return (
    <div className={styles.body}>
      <ShellViewport sessionId={session.id} shown={shown} />
      {session.status === "exited" && (
        <div className={styles.exitedBar} role="status" data-testid="agent-shell-exited">
          <span className={styles.exitedText}>
            <Icon name="terminal" size={13} />
            <span>{exitStatusLabel(session.exitCode, tx)}</span>
          </span>
          <span className={styles.exitedActions}>
            <Button size="small" variant="primary" onClick={() => restartShellSession(session.id)}>
              <T>Restart</T>
            </Button>
            <Button size="small" onClick={() => closeShellSession(session.id)}>
              <T>Close</T>
            </Button>
          </span>
        </div>
      )}
    </div>
  );
}
