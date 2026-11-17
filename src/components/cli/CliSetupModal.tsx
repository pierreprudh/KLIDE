// The picker's way in for a missing CLI — install it where you select it,
// then finish the login in a real terminal inside Klide, without leaving for
// a browser tab of docs and a Terminal.app round trip.
//
// One modal, three steps: choose the CLI (when opened generically), run the
// CLI's own official installer with its output shown, then complete the CLI's
// own interactive login in an embedded terminal. The exact install command is
// on screen before anything runs — the same consent a shell command gets.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { listen } from "@tauri-apps/api/event";
import "@xterm/xterm/css/xterm.css";
import { SETTINGS, useSetting } from "../../settingsStore";
import { terminalLook } from "../../terminalTheme";
import { Z } from "../../zLayers";
import { ProviderLogo } from "../ai/icons";
import { OutputStrip, terminalText } from "../settings/cliVersions";
import { delegateLabel } from "../../delegates";
import { cliVersion, runCliInstall } from "../../ipc/cliUpdates";
import { readSubscriptionStatus } from "../../ipc/aiProviders";
import { spawnCliLogin, writeCliLogin, resizeCliLogin } from "../../ipc/cliLogin";
import { CLIS_CHANGED_EVENT } from "../../hooks/useMissingDelegateClis";
import { errMessage } from "../../errors";

/** The CLIs the picker offers to install — those whose official installer
 *  Klide verified (`Delegate::install_command`). Kept here only for the
 *  chooser's rows; whether Install appears is Rust's answer, not this list. */
const INSTALLABLE = ["claude-code", "opencode"] as const;

type Props = {
  /** The delegate to set up, or `null` to offer the chooser first. */
  provider: string | null;
  onClose: () => void;
  /** Fires once the CLI is installed and logged in — the picker selects it. */
  onConnected?: (provider: string) => void;
};

type Step = "choose" | "install" | "login" | "ready";

export function CliSetupModal({ provider, onClose, onConnected }: Props) {
  const [chosen, setChosen] = useState<string | null>(provider);
  const [step, setStep] = useState<Step>(provider ? "install" : "choose");
  const [row, setRow] = useState<Awaited<ReturnType<typeof cliVersion>> | null>(null);
  const [output, setOutput] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const notified = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Escape closes, like every other dialog; and the dialog itself takes
  // focus, so a keyboard user isn't left typing into whatever was behind it.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    dialogRef.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Entering a CLI's flow: read the row (for the installer) and the login
  // state, then jump to the step that's actually left to do.
  useEffect(() => {
    if (!chosen) return;
    let cancelled = false;
    setRow(null);
    setNote(null);
    (async () => {
      try {
        const [version, status] = await Promise.all([
          cliVersion(chosen),
          readSubscriptionStatus(chosen),
        ]);
        if (cancelled) return;
        setRow(version);
        if (status.connected) {
          setStep("ready");
          announceReady(chosen);
        } else {
          setStep(status.installed ? "login" : "install");
        }
      } catch (e) {
        if (!cancelled) setNote(errMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chosen]);

  // The one-way door at the end: whatever learns the CLI is ready says so
  // exactly once, so the picker can land on it.
  function announceReady(id: string) {
    if (notified.current) return;
    notified.current = true;
    onConnected?.(id);
  }

  async function install() {
    if (!chosen || installing) return;
    setInstalling(true);
    setOutput("");
    try {
      const next = await runCliInstall(chosen, (chunk) =>
        setOutput((current) => (current ?? "") + chunk),
      );
      setRow(next);
      // The pickers dimming this CLI re-probe now, not on the next focus.
      window.dispatchEvent(new CustomEvent(CLIS_CHANGED_EVENT));
      if (next.installed) setStep("login");
    } catch (e) {
      setNote(errMessage(e));
    } finally {
      setInstalling(false);
    }
  }

  // After the login terminal exits (or on request): ask the CLI again.
  async function recheckLogin() {
    if (!chosen) return;
    setNote(null);
    try {
      const status = await readSubscriptionStatus(chosen);
      if (status.connected) {
        setStep("ready");
        announceReady(chosen);
        // A login changes the answer for the Welcome card's probe too, not
        // just for the pickers that dim a missing binary.
        window.dispatchEvent(new CustomEvent(CLIS_CHANGED_EVENT));
      } else {
        setNote(status.detail || "Still not logged in — try again below.");
      }
    } catch (e) {
      setNote(errMessage(e));
    }
  }

  const title = chosen ? delegateLabel(chosen) : "Install a CLI";

  return createPortal(
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: Z.modal,
        display: "grid",
        placeItems: "center",
        background: "rgba(0,0,0,0.16)",
        backdropFilter: "blur(2px)",
        WebkitBackdropFilter: "blur(2px)",
      }}
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${title} setup`}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(560px, calc(100vw - 32px))",
          maxHeight: "calc(100vh - 32px)",
          borderRadius: "var(--radius-lg)",
          background: "var(--bg-elevated)",
          border: "1px solid var(--border)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <header
          style={{
            height: 48,
            flexShrink: 0,
            padding: "0 16px",
            borderBottom: "1px solid var(--border)",
            display: "flex",
            alignItems: "center",
            gap: 10,
          }}
        >
          {chosen ? <ProviderLogo id={chosen as never} size={16} /> : null}
          <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--fg-strong)" }}>{title}</span>
        </header>

        <div
          style={{
            padding: 16,
            display: "flex",
            flexDirection: "column",
            gap: 12,
            overflowY: "auto",
          }}
        >
          {step === "choose" && (
            <>
              <p className="klide-row-description" style={{ margin: 0 }}>
                Run a subscription CLI as your agent — install it here, log in once, and no API
                key is needed anywhere.
              </p>
              {INSTALLABLE.map((id) => (
                <button
                  key={id}
                  type="button"
                  className="klide-settings-row"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 12,
                    width: "100%",
                    background: "transparent",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-md)",
                    padding: "12px 14px",
                    cursor: "pointer",
                    textAlign: "left",
                    color: "inherit",
                  }}
                  onClick={() => {
                    notified.current = false;
                    setChosen(id);
                  }}
                >
                  <ProviderLogo id={id} size={18} />
                  <span style={{ minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: 13, color: "var(--fg-strong)" }}>
                      {delegateLabel(id)}
                    </span>
                    <span style={{ display: "block", fontSize: 11.5, color: "var(--fg-dim)" }}>
                      {id === "claude-code"
                        ? "Your Claude or Anthropic subscription"
                        : "Your OpenCode account, or any provider it supports"}
                    </span>
                  </span>
                </button>
              ))}
            </>
          )}

          {step === "install" && chosen && (
            <>
              {row === null ? (
                <p className="klide-row-description" style={{ margin: 0 }}>
                  Reading the install command…
                </p>
              ) : row.installCommand ? (
                <>
                  <p className="klide-row-description" style={{ margin: 0 }}>
                    {delegateLabel(chosen)} installs with its own official script. Klide runs
                    exactly this, and shows everything it prints:
                  </p>
                  <pre
                    style={{
                      margin: 0,
                      padding: "10px 14px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-hover)",
                      fontFamily: "var(--font-mono)",
                      fontSize: 11.5,
                      color: "var(--fg-dim)",
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-all",
                    }}
                  >
                    {row.installCommand}
                  </pre>
                  <button
                    type="button"
                    className="klide-button"
                    disabled={installing}
                    onClick={() => void install()}
                    style={{ alignSelf: "flex-start" }}
                  >
                    {installing ? "Installing…" : `Install ${delegateLabel(chosen)}`}
                  </button>
                </>
              ) : (
                <p className="klide-row-description" style={{ margin: 0 }}>
                  Klide doesn't have an installer for {delegateLabel(chosen)} — install it from
                  its own documentation, and Klide picks it up from your PATH.
                </p>
              )}
              {note ? (
                <p className="klide-row-description" style={{ margin: 0, color: "var(--fg-strong)" }}>
                  {note}
                </p>
              ) : null}
            </>
          )}

          {step === "login" && chosen && (
            <>
              <p className="klide-row-description" style={{ margin: 0 }}>
                {delegateLabel(chosen)} is installed. Finish its login in the terminal below —
                it opens a browser and comes back here.
              </p>
              <LoginTerminal provider={chosen} onExit={() => void recheckLogin()} />
              {note ? (
                <p className="klide-row-description" style={{ margin: 0, color: "var(--fg-strong)" }}>
                  {note}
                </p>
              ) : null}
              <button
                type="button"
                className="klide-button klide-button-secondary"
                onClick={() => void recheckLogin()}
                style={{ alignSelf: "flex-start" }}
              >
                Check again
              </button>
            </>
          )}

          {step === "ready" && chosen && (
            <>
              <p className="klide-row-description" style={{ margin: 0, color: "var(--fg-strong)" }}>
                {delegateLabel(chosen)} is installed and logged in. You're ready.
              </p>
              <button type="button" className="klide-button" onClick={onClose}>
                Done
              </button>
            </>
          )}
        </div>

        {output !== null && step !== "login" && <OutputStrip text={terminalText(output)} />}
      </div>
    </div>,
    document.body,
  );
}

/** A small xterm bound to one CLI's login session — the same wiring a
 *  terminal tab uses (spawn, pty:data, pty_write, resize), with `pty:exit`
 *  reported so the flow can re-check the login. */
function LoginTerminal({ provider, onExit }: { provider: string; onExit: () => void }) {
  const [theme] = useSetting(SETTINGS.theme);
  const ref = useRef<HTMLDivElement>(null);
  const sessionId = `cli-login-${provider}`;

  useEffect(() => {
    if (!ref.current) return;
    const term = new Terminal({
      fontSize: 12,
      lineHeight: 1.4,
      ...terminalLook(theme),
      cursorBlink: true,
      scrollback: 2000,
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(ref.current);

    let disposed = false;
    let frame = 0;
    let sent = { rows: 0, cols: 0 };
    const syncSize = () => {
      if (disposed) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      if (term.rows <= 0 || term.cols <= 0) return;
      if (term.rows === sent.rows && term.cols === sent.cols) return;
      sent = { rows: term.rows, cols: term.cols };
      void resizeCliLogin(sessionId, term.rows, term.cols).catch(() => {});
    };
    const scheduleSync = () => {
      if (disposed || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        syncSize();
      });
    };
    syncSize();

    spawnCliLogin(sessionId, provider, term.rows, term.cols).catch((e) => {
      if (disposed) return;
      const msg = e instanceof Error ? e.message : String(e);
      term.writeln(`\x1b[31mLogin failed to start: ${msg}\x1b[0m`);
    });

    const unlistenData = listen<{ id: string; chunk: string }>("pty:data", (e) => {
      if (disposed || e.payload.id !== sessionId) return;
      term.write(e.payload.chunk);
    });
    const unlistenExit = listen<string>("pty:exit", (e) => {
      if (e.payload !== sessionId) return;
      onExit();
    });
    term.onData((data) => {
      if (disposed) return;
      void writeCliLogin(sessionId, data).catch(() => {});
    });

    const resize = new ResizeObserver(scheduleSync);
    resize.observe(ref.current);

    return () => {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
      unlistenData.then((u) => u());
      unlistenExit.then((u) => u());
      resize.disconnect();
      term.dispose();
    };
    // The exit listener is wired once per provider; `onExit` is a stable
    // recheck call from the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, theme]);

  return (
    <div
      ref={ref}
      style={{
        height: 260,
        borderRadius: "var(--radius-sm)",
        border: "1px solid var(--border)",
        background: "var(--bg)",
        padding: "8px 10px",
        overflow: "hidden",
      }}
    />
  );
}
