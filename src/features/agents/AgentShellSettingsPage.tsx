/** Settings › Agents › Shell Mode: default Agents view mode and interactive CLI launch options. */
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { AgentProvider, AgentViewMode } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { IconButton, Input, Select, T, type SelectOption } from "@/ui";
import { useSettingsForm } from "@/workbench/contributions";
import { providerIcon } from "./model";
import { useAgents } from "./store";
import styles from "./AgentShellSettingsPage.module.css";

const VIEW_MODE_OPTIONS: ReadonlyArray<SelectOption<AgentViewMode>> = [
  { value: "chat", label: "Chat Mode" },
  { value: "shell", label: "Shell Mode" },
];

/** Splits space- or newline-separated CLI arguments, honoring single and double quotes. */
export function parseShellArgs(text: string): { args: string[]; error: string | null } {
  const args: string[] = [];
  let current: string | null = null;
  let quote: '"' | "'" | null = null;
  for (const ch of text.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      current ??= "";
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current !== null) {
        args.push(current);
        current = null;
      }
    } else {
      current = (current ?? "") + ch;
    }
  }
  if (quote) {
    return { args, error: "Close the quoted argument before applying." };
  }
  if (current !== null) args.push(current);
  return { args, error: null };
}

/** Formats CLI arguments for editing in a single input field. */
export function formatShellArgs(args: readonly string[]): string {
  return args.map((arg) => (/^[\w./:=@%+,-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'"'"'`)}'`)).join(" ");
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const tx = useTx();
  return (
    <section className={styles.section} aria-label={tx(title)}>
      <div className={styles.sectionTitle}>
        <T>{title}</T>
        <span aria-hidden className={styles.sectionRule} />
      </div>
      <div className={styles.sectionBody}>{children}</div>
    </section>
  );
}

function Row({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <>
      {htmlFor ? (
        <label className={styles.label} htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <span className={styles.label}>{label}</span>
      )}
      <div className={styles.control}>{children}</div>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {hint && <p className={styles.rowHint}>{hint}</p>}
    </>
  );
}

export function AgentShellSettingsPage({ providers: injectedProviders }: { providers?: AgentProvider[] }) {
  const tx = useTx();
  const uid = useId();
  const form = useSettingsForm();

  const storeProviders = useAgents((s) => s.providers);
  const [fetchedProviders, setFetchedProviders] = useState<AgentProvider[]>([]);

  useEffect(() => {
    if (injectedProviders || storeProviders.length > 0 || !isTauri()) return;
    let alive = true;
    call(commands.agentProviders())
      .then((list) => {
        if (alive) setFetchedProviders(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [injectedProviders, storeProviders.length]);

  const providers = injectedProviders ?? (storeProviders.length > 0 ? storeProviders : fetchedProviders);

  const rawViewMode = form.useValue("agents.viewMode");
  const viewMode: AgentViewMode = rawViewMode === "shell" ? "shell" : "chat";

  const rawShellAgent = form.useValue("agents.shellAgent");
  const shellAgent = typeof rawShellAgent === "string" ? rawShellAgent : "";

  const rawShellCommand = form.useValue("agents.shellCommand");
  const shellCommand = typeof rawShellCommand === "string" ? rawShellCommand : "";

  const rawShellArgs = form.useValue("agents.shellArgs");
  const shellArgs = useMemo<string[]>(
    () => (Array.isArray(rawShellArgs) ? rawShellArgs.filter((v): v is string => typeof v === "string") : []),
    [rawShellArgs],
  );

  const [argsText, setArgsText] = useState(() => formatShellArgs(shellArgs));
  const [argsError, setArgsError] = useState<string | null>(null);

  useEffect(() => {
    const parsed = parseShellArgs(argsText);
    if (!parsed.error && sameStringList(parsed.args, shellArgs)) return;
    setArgsText(formatShellArgs(shellArgs));
    setArgsError(null);
    // Sync only when external staged value changes (e.g., Reset in Settings dialog).
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [shellArgs]);

  const agentOptions = useMemo<SelectOption<string>[]>(() => {
    const sorted = [...providers].sort((a, b) => Number(b.installed) - Number(a.installed));
    const options: SelectOption<string>[] = [{ value: "", label: "Auto (Default Agent)", icon: "toolwindow-agents" }];
    for (const p of sorted) {
      options.push({
        value: p.id,
        label: p.name,
        verbatim: true,
        icon: providerIcon(p.id),
        detail: p.installed ? undefined : tx("Not found"),
      });
    }
    if (shellAgent && shellAgent !== "system" && !sorted.some((p) => p.id === shellAgent)) {
      options.push({
        value: shellAgent,
        label: shellAgent,
        verbatim: true,
        icon: providerIcon(shellAgent),
      });
    }
    options.push({ value: "system", label: "System Shell", icon: "terminal" });
    return options;
  }, [providers, shellAgent, tx]);

  const handleArgsChange = (nextText: string) => {
    setArgsText(nextText);
    const parsed = parseShellArgs(nextText);
    if (parsed.error) {
      setArgsError(tx(parsed.error));
      return;
    }
    setArgsError(null);
    form.set("agents.shellArgs", parsed.args);
  };

  return (
    <div className={styles.page} data-testid="agent-shell-settings-page">
      <p className={styles.lead}>
        <T>
          Shell Mode runs an interactive AI agent CLI or system shell in an editor tab of the main window. Switching
          between Chat Mode and Shell Mode keeps live shell sessions running; this page lists them and opens new ones.
        </T>
      </p>

      <Section title="Mode">
        <div className={styles.form}>
          <Row
            label={<T>Default Mode</T>}
            htmlFor={`${uid}-view-mode`}
            hint={<T>Choose whether the Agents tool window opens in Chat Mode or Shell Mode.</T>}
          >
            <div className={styles.select}>
              <Select
                id={`${uid}-view-mode`}
                aria-label={tx("Default Mode")}
                value={viewMode}
                options={VIEW_MODE_OPTIONS}
                onChange={(next) => form.set("agents.viewMode", next)}
              />
            </div>
          </Row>
        </div>
      </Section>

      <Section title="Launch">
        <div className={styles.form}>
          <Row
            label={<T>Default Shell Agent</T>}
            htmlFor={`${uid}-shell-agent`}
            hint={<T>Agent CLI launched when opening a new Shell Mode session, or your default system shell.</T>}
          >
            <div className={styles.select}>
              <Select
                id={`${uid}-shell-agent`}
                aria-label={tx("Default Shell Agent")}
                alignDetails
                value={shellAgent}
                options={agentOptions}
                onChange={(next) => form.set("agents.shellAgent", next)}
              />
            </div>
          </Row>

          <Row
            label={<T>Custom Command</T>}
            htmlFor={`${uid}-shell-command`}
            hint={<T>Optional executable or command line override. Leave empty to launch the selected agent's CLI.</T>}
          >
            <div className={styles.field}>
              <Input
                id={`${uid}-shell-command`}
                mono
                value={shellCommand}
                placeholder={tx("Auto-resolve selected agent CLI")}
                onChange={(e) => form.set("agents.shellCommand", e.target.value)}
              />
              {shellCommand && (
                <IconButton
                  icon="undo"
                  title="Reset custom command"
                  onClick={() => form.set("agents.shellCommand", "")}
                />
              )}
            </div>
          </Row>

          <Row
            label={<T>Extra Arguments</T>}
            htmlFor={`${uid}-shell-args`}
            error={argsError}
            hint={
              <T>
                Optional arguments appended when starting Shell Mode. Separate with spaces; quote values containing
                spaces.
              </T>
            }
          >
            <div className={styles.field}>
              <Input
                id={`${uid}-shell-args`}
                mono
                value={argsText}
                placeholder="--model sonnet"
                onChange={(e) => handleArgsChange(e.target.value)}
              />
              {argsText && (
                <IconButton
                  icon="undo"
                  title="Reset extra arguments"
                  onClick={() => {
                    setArgsText("");
                    setArgsError(null);
                    form.set("agents.shellArgs", []);
                  }}
                />
              )}
            </div>
          </Row>
        </div>
      </Section>
    </div>
  );
}
