import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ProviderId } from "../agent/types";
import { KlideMark, ProviderLogo } from "./ai/icons";
import { ConnectorMark } from "./linkMark";
import { Kbd } from "./Kbd";
import { AgentMark, PythonMark } from "./fileMarks";
import { isDelegateProvider, providerName } from "../agent/providers";
import { highlightCode } from "./markdown";
import { parseScriptCommand, type ScriptCommand } from "./scriptCommand";

type Props = {
  command: string;
  kind?: "command" | "network" | "message" | "worker" | "connector" | "hooks";
  /** For a connector tool: the connector id, for its mark. `peer` holds its
   *  label, said in words only when the mark alone wouldn't name it. */
  connector?: string;
  /** For a message: the peer it goes to, by thread title. For a worker
   *  dispatch: who is being sent and as what — "Claude Code implementer", two
   *  facts set apart by a space, not a dot. */
  peer?: string;
  peerProvider?: ProviderId | null;
  /** For a worker dispatch: the Delegate's provider id, so the card wears its
   *  mark in front of the name — the same logo the picker and the rail use. */
  worker?: ProviderId;
  detail?: string;
  externalPaths?: string[];
  /** The Python a command would start, resolved by Rust with the exact PATH
   *  the command gets (command_env.rs). Shown on a script's card. */
  interpreter?: CommandInterpreter;
  onReject: () => void;
  onApproveOnce?: () => void;
  /** Approve this exact command for the rest of the run (allowlist, session). */
  onApproveForRun?: () => void;
  /** Approve this exact command for future runs in this workspace (project
   *  allowlist, persisted). */
  onApproveForProject?: () => void;
  pattern?: string;
  onApprovePattern?: (pattern: string) => void;
  /** Full auto, said on the card. On a command card: put the Run this card
   *  belongs to on the full-auto rung — this command runs, and so does every
   *  later one, unasked (offered where the Run has no foot bar of its own: a
   *  worker drawn on its parent's conversation). On a worker dispatch card:
   *  dispatch, and start the worker on that rung. */
  onFullAuto?: () => void;
  /** The card the run is blocked on answers the keyboard: ⏎ approves once,
   *  esc denies — from anywhere that isn't a text field. (The composer
   *  handles its own ⏎ / esc while it is empty, so the user never has to
   *  leave it.) Only one card on screen may hold this. */
  hotkeys?: boolean;
};

/** Mirrors Rust `command_env::Interpreter`. */
export type CommandInterpreter = {
  path: string;
  version?: string | null;
  /** The venv folder it belongs to, relative to the command's folder. */
  venv?: string | null;
};

/** Where an interpreter lives: its venv (`.venv`), else its folder with the
 *  home directory shortened (`~/.pyenv/shims`, `/usr/bin`). */
export function interpreterPlace(interpreter: CommandInterpreter): string {
  return interpreter.venv
    ?? interpreter.path.replace(/\/[^/]+$/, "").replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

const REDUCED_MOTION = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** The Python mark and `python3`; hovering them slides out, from behind the
 *  name, which Python it is — version, then where it lives. Hidden at rest so
 *  the card stays one quiet line. */
function ScriptInterpreter({ head, interpreter }: { head: string; interpreter?: CommandInterpreter }) {
  const [shown, setShown] = useState(false);
  // The label's own width: the clip opens to exactly this, so the whole
  // duration is spent on visible travel (a generous max-width finishes the
  // visible part in a fraction of it and reads as a snap).
  const [width, setWidth] = useState(0);
  const measure = (node: HTMLSpanElement | null) => {
    if (node && node.scrollWidth !== width) setWidth(node.scrollWidth);
  };
  // Opening takes its time; closing gets out of the way a little faster.
  const timing = shown ? "600ms var(--ease-soft)" : "400ms var(--ease-soft)";
  return (
    <span
      onMouseEnter={() => setShown(true)}
      onMouseLeave={() => setShown(false)}
      style={{ display: "inline-flex", alignItems: "baseline", maxWidth: "100%", verticalAlign: "bottom" }}
    >
      <span style={{ display: "inline-flex", alignSelf: "center", marginRight: 7 }}>
        <PythonMark size={13} />
      </span>
      {/* The reveal clips at the name's right edge, so the label slides out
          from behind it rather than fading in beside it. */}
      <span>{head}</span>
      {interpreter && (
        <span
          aria-label={`${interpreter.version ? `Python ${interpreter.version}, ` : ""}${interpreter.path}`}
          style={{
            display: "inline-block",
            overflow: "hidden",
            minWidth: 0,
            width: shown ? width : 0,
            transition: REDUCED_MOTION ? undefined : `width ${timing}`,
          }}
        >
          <span
            ref={measure}
            style={{
              display: "inline-flex",
              gap: 8,
              paddingLeft: 10,
              whiteSpace: "nowrap",
              fontFamily: "var(--font-ui)",
              fontSize: 11,
              color: "var(--fg-dim)",
              opacity: shown ? 1 : 0,
              transform: shown || REDUCED_MOTION ? "none" : "translateX(-40%)",
              willChange: "transform, opacity",
              transition: REDUCED_MOTION ? `opacity ${timing}` : `transform ${timing}, opacity ${timing}`,
            }}
          >
            {interpreter.version && <span>{interpreter.version}</span>}
            <span>{interpreterPlace(interpreter)}</span>
          </span>
        </span>
      )}
    </span>
  );
}

/** Is this key event already owned by a text field? Then the card stays out. */
function targetIsEditable(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  const tag = t.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable;
}

/** A bare icon action — no container, just the glyph, coloring on hover. Keeps
 *  the command card minimal per the design direction. The scope actions
 *  (this run, this project, a pattern) wear this: they are the quiet
 *  options, dimmer than the decision itself. */
function BareAction({
  label,
  tone,
  onClick,
  children,
}: {
  label: string;
  tone: "danger" | "accent" | "neutral";
  onClick: () => void;
  children: ReactNode;
}) {
  const hoverFg = tone === "danger" ? "var(--diff-remove)" : tone === "accent" ? "var(--accent)" : "var(--fg-strong)";
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="klide-command-card-scope"
      style={{
        flexShrink: 0,
        width: 20,
        height: 20,
        display: "grid",
        placeItems: "center",
        padding: 0,
        border: "none",
        background: "transparent",
        color: "var(--fg-dim)",
        cursor: "default",
        transition: "color var(--motion-fast) var(--ease-out)",
      }}
      onMouseEnter={(e) => (e.currentTarget.style.color = hoverFg)}
      onMouseLeave={(e) => (e.currentTarget.style.color = "var(--fg-dim)")}
    >
      {children}
    </button>
  );
}

/** The decision itself, said in a word — "Run", "Deny" — with its key beside
 *  it when the card answers the keyboard. Text, not a glyph: a decision the
 *  run is blocked on should not have to be decoded from a check mark. No
 *  container; the accent colour alone marks the primary one. */
function WordAction({
  label,
  tone,
  keycap,
  title,
  className,
  onClick,
}: {
  label: string;
  /** `neutral` is a standing choice said in a word ("Full auto"): dim at
   *  rest, full strength under the pointer, never the danger red. */
  tone: "danger" | "accent" | "neutral";
  keycap?: string;
  /** What the word means here, when the word alone would not say. */
  title?: string;
  className?: string;
  onClick: () => void;
}) {
  const fg = tone === "accent" ? "var(--accent)" : "var(--fg-subtle)";
  const hoverFg = tone === "accent" ? "var(--accent-hover)" : tone === "danger" ? "var(--diff-remove)" : "var(--fg-strong)";
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={title ?? (keycap ? `${label} (${keycap})` : label)}
      title={title ?? (keycap ? `${label} (${keycap})` : label)}
      className={className}
      data-keycap={keycap ? "true" : undefined}
      style={{
        flexShrink: 0,
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        height: 22,
        padding: "0 2px",
        border: "none",
        background: "transparent",
        color: fg,
        font: "inherit",
        fontSize: 12,
        fontWeight: tone === "accent" ? 500 : 400,
        cursor: "default",
        transition: "color var(--motion-fast) var(--ease-out)",
      }}
      onMouseEnter={(e) => (e.currentTarget.style.color = hoverFg)}
      onMouseLeave={(e) => (e.currentTarget.style.color = fg)}
    >
      <span className="klide-command-card-word">{label}</span>
      {keycap && <Kbd keys={[keycap]} />}
    </button>
  );
}

/** How many lines of a script the card shows before "N more lines". */
const SCRIPT_PREVIEW_LINES = 3;

/** A Python script under its card's header: the program as code, no gutter,
 *  first lines only until asked — every line is one click away, nothing is
 *  hidden for good. */
function ScriptBody({ script }: { script: ScriptCommand }) {
  const [open, setOpen] = useState(false);
  const extra = script.lines.length - SCRIPT_PREVIEW_LINES;
  const shown = open || extra <= 0 ? script.lines : script.lines.slice(0, SCRIPT_PREVIEW_LINES);
  return (
    <div style={{ flexBasis: "100%", minWidth: 0, borderTop: "1px solid var(--border)", paddingTop: 6 }}>
      <pre
        style={{
          margin: 0,
          fontFamily: "var(--font-mono)",
          fontSize: 11,
          lineHeight: 1.55,
          color: "var(--fg-muted)",
          overflowX: "auto",
          maxHeight: open ? 280 : undefined,
          overflowY: open ? "auto" : undefined,
        }}
      >
        <code style={{ fontFamily: "inherit" }}>{highlightCode(shown.join("\n"))}</code>
      </pre>
      {extra > 0 && (
        <button
          type="button"
          onClick={() => setOpen((was) => !was)}
          style={{ marginTop: 2, padding: 0, border: "none", background: "none", font: "inherit", fontSize: 11, color: "var(--fg-subtle)", cursor: "default" }}
        >
          {open ? "Show less" : `${extra} more line${extra === 1 ? "" : "s"}`}
        </button>
      )}
    </div>
  );
}

/** Shell-command approval — minimal: the command in mono with a `$` prompt,
 *  the quiet scope options as bare icons (approve-for-run 📌,
 *  approve-for-project 🗂, pattern), a hairline, then the decision in words
 *  (Deny · Run) with its keys when the card answers them. No heavy framing,
 *  no icon containers. Lives inline under the requesting turn. A network
 *  target and a message from another agent take the same card: the message
 *  shows the peer where the `$` would be, then the text. */
export function InlineCommandReview({
  command,
  kind = "command",
  peer,
  peerProvider,
  worker,
  connector,
  detail,
  externalPaths = [],
  interpreter,
  onReject,
  onApproveOnce,
  onApproveForRun,
  onApproveForProject,
  pattern,
  onApprovePattern,
  onFullAuto,
  hotkeys = false,
}: Props) {
  // A command that is entirely a Python script shows as one: the mark where
  // `$` would be, the files it writes in the reason line, the program below.
  // No pattern offer — `python3 *` would approve every script there is.
  const script = useMemo(() => (kind === "command" ? parseScriptCommand(command) : null), [kind, command]);
  const canApprovePattern = !script && !!pattern && !!onApprovePattern && pattern !== command;
  // ⏎ approves once, esc denies — but only when no text field owns the key,
  // and never a key something else already answered (the composer prevents
  // default on the ⏎ it handles, so an approval is never counted twice).
  useEffect(() => {
    if (!hotkeys) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || targetIsEditable(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Enter" && onApproveOnce) { e.preventDefault(); onApproveOnce(); }
      else if (e.key === "Escape") { e.preventDefault(); onReject(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hotkeys, onApproveOnce, onReject]);
  const approveRunLabel =
    kind === "connector" ? "Approve this tool for this run"
      : kind === "network" ? "Approve target for this run"
      : kind === "message" ? "Approve messages from this agent for this run"
        : "Approve for this run";
  // The decision, in the verb the kind calls for.
  const approveOnceLabel =
    kind === "worker" ? "Dispatch"
      : kind === "message" ? "Accept"
      : kind === "command" ? "Run"
        : "Allow";
  const rejectLabel = kind === "message" ? "Decline" : kind === "worker" ? "Cancel" : "Deny";
  // The sender is the coding agent, independent of the model it runs.
  const sender = peerProvider && isDelegateProvider(peerProvider)
    ? { node: <ProviderLogo id={peerProvider} size={16} />, label: providerName(peerProvider) }
    : peerProvider
      ? { node: <KlideMark size={16} />, label: "Kit" }
      : { node: <AgentMark size={16} />, label: "Klide agent" };
  const hasScopeActions = !!onApproveForRun || !!onApproveForProject || (kind === "command" && canApprovePattern);
  const approveProjectLabel =
    kind === "connector" ? "Approve this tool for this project"
      : kind === "network" ? "Approve target for this project"
        : "Approve for this project";
  return (
    <div
      className="ai-qa-card klide-command-card"
      data-hotkeys={hotkeys ? "true" : undefined}
      style={{
        // A touch narrower than the composer below it, centered.
        margin: "0 16px 8px",
        display: "flex",
        alignItems: "center",
        // In a narrow panel the actions drop under the command instead of
        // squeezing it to nothing (they never shrink; the command did).
        flexWrap: "wrap",
        gap: 8,
        rowGap: 6,
        padding: "7px 10px",
        borderRadius: 10,
        border: "1px solid var(--border)",
        background: "color-mix(in srgb, var(--bg-elevated) 90%, transparent)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
      }}
    >
      <span
        className="klide-command-card-text"
        style={{
          flex: "1 1 160px",
          minWidth: 0,
          display: "grid",
          gap: 2,
        }}
      >
        <span
          style={{
            minWidth: 0,
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.5,
            color: "var(--fg-strong)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            // A hooks card allows every command it lists, so each gets its
            // own line in full; every other card is one line.
            whiteSpace: kind === "hooks" ? "pre-wrap" : "nowrap",
            overflowWrap: kind === "hooks" ? "anywhere" : undefined,
          }}
          title={script || kind === "hooks" ? undefined : command}
        >
          {kind === "command" && !script && <span style={{ color: "var(--fg-dim)", userSelect: "none" }}>› </span>}
          {kind === "connector" && connector && (
            // The mark, then — for anything but GitHub, whose mark says it — the
            // connector's name, set apart from the tool by space, not a dot.
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, verticalAlign: "bottom", marginRight: 7 }}>
              <ConnectorMark connector={connector} size={13} />
              {connector !== "github" && peer && <span style={{ color: "var(--accent)", fontWeight: 500 }}>{peer}</span>}
            </span>
          )}
          {kind === "message" && peer && (
            <span style={{ display: "inline-flex", verticalAlign: "bottom", alignItems: "center", gap: 6, marginRight: 7, color: "var(--accent)", fontWeight: 500 }}>
              {peer !== "operator" && <span role="img" aria-label={sender.label} title={sender.label} style={{ display: "inline-flex" }}>{sender.node}</span>}
              @{peer}
            </span>
          )}
          {kind === "worker" && peer && (
            <span style={{ color: "var(--accent)", fontWeight: 500, display: "inline-flex", alignItems: "center", gap: 6, verticalAlign: "bottom" }}>
              {worker && <ProviderLogo id={worker} size={14} />}
              <span>{peer} →</span>
            </span>
          )}{kind === "worker" && peer && " "}
          {script ? <ScriptInterpreter head={script.head} interpreter={interpreter} /> : command}
        </span>
        {(detail || externalPaths.length > 0 || (script && script.writes.length > 0)) && (
          <span
            style={{
              minWidth: 0,
              fontSize: 11,
              lineHeight: 1.35,
              color: "var(--fg-subtle)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={[script?.writes.length ? `Writes ${script.writes.join(", ")}.` : "", detail, externalPaths.length ? `Outside workspace: ${externalPaths.join(", ")}` : ""].filter(Boolean).join(" ")}
          >
            {/* A script's write targets lead: in a narrow panel the line
                truncates, and the file is what the reader needs. */}
            {script && script.writes.length > 0 && (
              <>
                Writes{" "}
                {script.writes.map((path, i) => (
                  <span key={path}>
                    {i > 0 && ", "}
                    <span style={{ fontFamily: "var(--font-mono)" }}>{path.split("/").pop()}</span>
                  </span>
                ))}
                .{detail ? " " : ""}
              </>
            )}
            {detail}
            {externalPaths.length > 0 ? `${detail ? " " : ""}Outside workspace: ${externalPaths.join(", ")}` : ""}
          </span>
        )}
      </span>
      <span style={{ flexShrink: 0, marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
        {onApproveForRun && (
          <BareAction label={approveRunLabel} tone="neutral" onClick={onApproveForRun}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="17" x2="12" y2="22" />
              <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z" />
            </svg>
          </BareAction>
        )}
        {onApproveForProject && (
          <BareAction label={approveProjectLabel} tone="neutral" onClick={onApproveForProject}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
            </svg>
          </BareAction>
        )}
        {kind === "command" && canApprovePattern && (
          <BareAction label={`Approve pattern: ${pattern}`} tone="neutral" onClick={() => onApprovePattern!(pattern!)}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 6h16M4 12h10M4 18h7" />
              <path d="m17 14 1 2 2 .5-1.4 1.5.2 2-1.8-.9-1.8.9.2-2L14 16.5l2-.5Z" />
            </svg>
          </BareAction>
        )}
        {hasScopeActions && (
          // A hairline between the options and the decision, the card's one
          // divider.
          <span aria-hidden="true" className="klide-command-card-scope" style={{ width: 1, height: 14, background: "var(--border)", margin: "0 2px" }} />
        )}
        {(kind === "command" || kind === "worker") && onFullAuto && (
          <WordAction
            className="klide-command-card-scope"
            label="Full auto"
            title={kind === "worker" ? "Dispatch on full auto: the worker runs its commands without asking" : "Run this and every later command without asking"}
            tone="neutral"
            onClick={onFullAuto}
          />
        )}
        <WordAction label={rejectLabel} tone="danger" keycap={hotkeys ? "Esc" : undefined} onClick={onReject} />
        {onApproveOnce && <WordAction label={approveOnceLabel} tone="accent" keycap={hotkeys ? "↵" : undefined} onClick={onApproveOnce} />}
      </span>
      {script && <ScriptBody script={script} />}
    </div>
  );
}
