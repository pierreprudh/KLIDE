// Klide on the phone — the six frames docs/MOBILE_APP.md opens with, drawn with
// the app's own tokens and marks.
//
// The language is reduction: one object per screen, white paper, no dividers,
// floating round controls, one pill action. State is carried by type, never by
// dots or chips, and motion eases without overshoot.
//
// Browser-only fixture. `?frame=1…6&zoom=2` captures one screen;
// `&resolved=applied|rejected` and `&sent=1` hold the two end states.
import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";
import "./mobile-app.css";
import { KlideMark } from "../src/components/ai/icons";
import { PixelNature } from "../src/components/PixelNature";
import { ProviderModelMark, conversationMark } from "../src/modelIdentity";
import { CheckIcon, ChevronIcon, SendIcon } from "../src/icons";
import type { ProviderId } from "../src/agent/types";

const c = {
  strong: "var(--fg-strong)",
  subtle: "var(--fg-subtle)",
  dim: "var(--fg-dim)",
  accent: "var(--accent-strong)",
  paper: "var(--bg-elevated)",
  fill: "var(--bg)",
};
const ui = "var(--font-ui)";
const mono = "var(--font-mono)";
const brand = '"Inter", var(--font-ui)';
const QUERY = new URLSearchParams(location.search);

/** One soft lift for everything that floats: round controls, the composer. */
const FLOAT = "0 1px 2px rgba(28, 28, 28, 0.05), 0 6px 20px rgba(28, 28, 28, 0.06)";

/* Midnight for the pairing sheet. Inline because tokens.css scopes themes to
   `:root[data-theme]` and this page shows two at once. */
const MIDNIGHT = {
  "--bg": "#1F1F1C",
  "--bg-elevated": "#11110F",
  "--bg-hover": "rgba(237, 239, 236, 0.08)",
  "--fg-strong": "#EDEFEC",
  "--fg-subtle": "#8D8B84",
  "--fg-dim": "rgba(237, 239, 236, 0.4)",
  "--control-primary-bg": "#EDEFEC",
  "--control-primary-fg": "#11110F",
} as unknown as CSSProperties;

/** A stagger is a list, not a cascade: 30ms apart, capped at the sixth step. */
const at = (step: number): CSSProperties => ({ animationDelay: `${Math.min(step, 6) * 30}ms` });

/* ── primitives ──────────────────────────────────────────────────────────── */

function Pressable({ children, onClick, style, className = "", row, label }: { children: ReactNode; onClick?: () => void; style?: CSSProperties; className?: string; row?: boolean; label?: string }) {
  const [down, setDown] = useState(false);
  const up = () => setDown(false);
  return (
    <button
      type="button"
      aria-label={label}
      className={`${row ? "press-row" : "press"} ${className}`.trim()}
      data-down={down}
      onClick={onClick}
      onPointerDown={() => setDown(true)}
      onPointerUp={up}
      onPointerLeave={up}
      onPointerCancel={up}
      onBlur={up}
      style={{ fontFamily: ui, border: "none", background: "transparent", color: "inherit", padding: 0, cursor: "pointer", ...style }}
    >
      {children}
    </button>
  );
}

/** The round floating control — back, more, the model. 40pt, white, one soft lift. */
function Round({ children, label, onClick, style }: { children: ReactNode; label: string; onClick?: () => void; style?: CSSProperties }) {
  return (
    <Pressable
      label={label}
      onClick={onClick}
      style={{ width: 40, height: 40, borderRadius: 20, background: c.paper, boxShadow: `inset 0 0 0 1px var(--border), ${FLOAT}`, color: c.strong, display: "grid", placeItems: "center", flexShrink: 0, ...style }}
    >
      {children}
    </Pressable>
  );
}

function Pill({ children, quiet, onClick, height = 52 }: { children: ReactNode; quiet?: boolean; onClick?: () => void; height?: number }) {
  return (
    <Pressable
      onClick={onClick}
      style={{
        width: "100%",
        height,
        borderRadius: height / 2,
        background: quiet ? c.paper : "var(--control-primary-bg)",
        color: quiet ? c.strong : "var(--control-primary-fg)",
        fontSize: 16,
        fontWeight: 500,
      }}
    >
      {children}
    </Pressable>
  );
}

function Back() {
  return (
    <Round label="Back">
      <span style={{ display: "inline-flex", transform: "rotate(90deg)" }}>
        <ChevronIcon size={16} />
      </span>
    </Round>
  );
}

function Grabber() {
  return <div style={{ width: 36, height: 5, borderRadius: 3, background: c.dim, opacity: 0.5 }} />;
}

function useSheetDrag() {
  const [dy, setDy] = useState(0);
  const [dragging, setDragging] = useState(false);
  const origin = useRef(0);
  const settle = () => {
    setDragging(false);
    setDy(0);
  };
  return {
    style: { transform: `translateY(${dy}px)`, transition: dragging ? "none" : "transform var(--sheet-enter) var(--ease-soft)" } as CSSProperties,
    handlers: {
      onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        origin.current = e.clientY - dy;
        setDragging(true);
      },
      onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
        if (!dragging) return;
        const raw = e.clientY - origin.current;
        setDy(raw > 0 ? raw : raw * 0.18);
      },
      onPointerUp: settle,
      onPointerCancel: settle,
    },
  };
}

/* ── glyphs ──────────────────────────────────────────────────────────────── */

const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" } as const;

function ScanGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
      <path d="M3 8V5.5A2.5 2.5 0 0 1 5.5 3H8M16 3h2.5A2.5 2.5 0 0 1 21 5.5V8M21 16v2.5a2.5 2.5 0 0 1-2.5 2.5H16M8 21H5.5A2.5 2.5 0 0 1 3 18.5V16" />
    </svg>
  );
}

function MailGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="m4 7 8 6 8-6" />
    </svg>
  );
}

function MoreGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
      <circle cx="3" cy="8" r="1.4" />
      <circle cx="8" cy="8" r="1.4" />
      <circle cx="13" cy="8" r="1.4" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/* ── phone chrome ────────────────────────────────────────────────────────── */

function StatusBar({ color = c.strong }: { color?: string }) {
  return (
    <div style={{ height: 54, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 30px 0 36px", color }}>
      <span style={{ fontSize: 15, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>9:41</span>
      <svg width="68" height="12" viewBox="0 0 68 12" aria-hidden="true" fill="currentColor">
        {[4, 6.5, 9, 11.5].map((h, i) => (
          <rect key={i} x={i * 4.6} y={12 - h} width="3" height={h} rx="1" />
        ))}
        <path d="M30 11.2a1.3 1.3 0 1 0 0-2.6 1.3 1.3 0 0 0 0 2.6Z" />
        <path d="M25.6 6.1a6.2 6.2 0 0 1 8.8 0M23.2 3.4a9.6 9.6 0 0 1 13.6 0" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" />
        <rect x="41.7" y="1.2" width="22" height="10.6" rx="3" stroke="currentColor" strokeOpacity="0.4" fill="none" />
        <rect x="43.4" y="2.9" width="16" height="7.2" rx="1.7" />
        <rect x="65" y="4.4" width="2" height="4.2" rx="1" fillOpacity="0.45" />
      </svg>
    </div>
  );
}

function HomeBar() {
  return (
    <div style={{ height: 30, flexShrink: 0, display: "grid", placeItems: "end center", paddingBottom: 8 }}>
      <span style={{ width: 134, height: 5, borderRadius: 3, background: c.strong, opacity: 0.85 }} />
    </div>
  );
}

function Phone({ title, dark, bare, children }: { title: string; dark?: boolean; bare?: boolean; children: ReactNode }) {
  return (
    <figure style={{ margin: 0, display: "grid", gap: 16, justifyItems: "center" }}>
      <div
        style={{
          ...(dark ? MIDNIGHT : {}),
          width: 390,
          height: 844,
          borderRadius: 48,
          background: c.paper,
          color: c.strong,
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          position: "relative",
          fontFamily: ui,
          boxShadow: "0 0 0 1px rgba(28, 28, 28, 0.06), 0 30px 60px rgba(28, 28, 28, 0.08)",
        }}
      >
        {children}
      </div>
      {!bare && <figcaption style={{ fontSize: 13, color: c.subtle }}>{title}</figcaption>}
    </figure>
  );
}

/* ── composer ────────────────────────────────────────────────────────────── */

function Send({ active, onClick }: { active?: boolean; onClick?: () => void }) {
  return (
    <Pressable
      label="Send"
      onClick={active ? onClick : undefined}
      style={{
        width: 36,
        height: 36,
        borderRadius: 18,
        display: "grid",
        placeItems: "center",
        background: active ? "var(--control-primary-bg)" : c.fill,
        color: active ? "var(--control-primary-fg)" : c.dim,
        flexShrink: 0,
      }}
    >
      <SendIcon size={16} />
    </Pressable>
  );
}

/** A floating capsule: `+`, the line, send. The model lives in the header, not here. */
function Composer({ placeholder, children, active, onSend }: { placeholder?: string; children?: ReactNode; active?: boolean; onSend?: () => void }) {
  return (
    <div style={{ padding: "8px 16px 6px", flexShrink: 0 }}>
      <div style={{ background: c.paper, borderRadius: 26, boxShadow: `inset 0 0 0 1px var(--border), ${FLOAT}`, padding: children ? "12px 8px 8px 16px" : 8 }}>
        {children}
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ width: 36, height: 36, display: "grid", placeItems: "center", color: c.subtle, flexShrink: 0, marginLeft: children ? -8 : 0 }}>
            <PlusGlyph />
          </span>
          <span style={{ flex: 1, minWidth: 0, fontSize: 16, color: c.dim, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{placeholder}</span>
          <Send active={active} onClick={onSend} />
        </div>
      </div>
    </div>
  );
}

/* ── 1 · Meet Kit ────────────────────────────────────────────────────────── */

function Welcome() {
  return (
    <>
      <StatusBar />
      <div style={{ display: "flex", justifyContent: "flex-end", padding: "4px 20px 0" }}>
        <Round label="More" style={at(1)}>
          <MoreGlyph />
        </Round>
      </div>
      <div className="rise" style={{ textAlign: "center", marginTop: 28, ...at(2) }}>
        <div style={{ fontFamily: brand, fontSize: 28, fontWeight: 500, letterSpacing: -0.6 }}>Meet Kit</div>
        <div style={{ fontSize: 15, color: c.subtle, marginTop: 8 }}>Your Mac keeps the agents.</div>
      </div>
      <div style={{ flex: 1, display: "grid", placeItems: "center" }}>
        <div className="pop" style={at(4)}>
          <KlideMark size={120} />
        </div>
      </div>
      <div className="rise" style={{ padding: "0 24px 12px", ...at(6) }}>
        <Pill>Get started</Pill>
      </div>
      <HomeBar />
    </>
  );
}

/* ── 2 · Pair ────────────────────────────────────────────────────────────── */

function PairSheet() {
  const sheet = useSheetDrag();
  return (
    <div style={{ flex: 1, position: "relative", background: "#11110F" }}>
      <div style={{ position: "absolute", inset: "0 0 320px" }}>
        <PixelNature className="film" order="moonsea" speed={0.5} />
      </div>
      <div style={{ position: "absolute", top: 0, left: 0, right: 0 }}>
        <StatusBar color="#FFFFFF" />
      </div>
      <div className="sheet-in" style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
        <div style={{ background: c.paper, borderRadius: "32px 32px 0 0", padding: "0 24px", display: "flex", flexDirection: "column", alignItems: "center", ...sheet.style }}>
          <div {...sheet.handlers} className="grab" style={{ padding: "12px 60px 10px" }}>
            <Grabber />
          </div>
          <div className="pop" style={{ width: 44, height: 44, borderRadius: 22, background: c.fill, color: c.strong, display: "grid", placeItems: "center", marginTop: 12, ...at(2) }}>
            <ScanGlyph />
          </div>
          <div className="rise" style={{ fontSize: 20, fontWeight: 500, letterSpacing: -0.3, marginTop: 16, ...at(3) }}>
            Pair with your Mac
          </div>
          <div className="rise" style={{ fontSize: 14, lineHeight: 1.55, color: c.subtle, marginTop: 8, textAlign: "center", ...at(4) }}>
            In Klide on your Mac, open
            <br />
            <span style={{ color: c.strong }}>Settings → Devices → Show code</span>
          </div>
          <div className="rise" style={{ width: "100%", marginTop: 28, ...at(5) }}>
            <Pill>Open camera</Pill>
          </div>
          <div style={{ fontSize: 15, color: c.subtle, padding: "16px 0 8px" }}>Type a code instead</div>
          <HomeBar />
        </div>
      </div>
    </div>
  );
}

/* ── 3 · Threads ─────────────────────────────────────────────────────────── */

type Row = { title: string; meta: string; time: string; provider: ProviderId; model: string; waiting?: boolean };

const NOW: Row[] = [
  { title: "Fix the compaction marker replay", meta: "Waiting on you · 1 edit", time: "now", provider: "anthropic", model: "claude-opus-4-5", waiting: true },
  { title: "Benchmark qwen3.5 tool calls", meta: "Working · 4m", time: "4m", provider: "ollama", model: "qwen3.5:9b" },
];
const EARLIER: Row[] = [
  { title: "Release notes for 0.6.11", meta: "KLIDE", time: "2h", provider: "claude-code", model: "default" },
  { title: "Why is the sheet surface slow?", meta: "KLIDE", time: "Yesterday", provider: "codex", model: "default" },
  { title: "Draft the Orb comparison", meta: "notes", time: "Fri", provider: "openrouter", model: "deepseek/deepseek-v3.2" },
];

function ThreadRow({ row, step }: { row: Row; step: number }) {
  return (
    <Pressable row className="rise" label={row.title} style={{ width: "100%", display: "flex", alignItems: "center", gap: 14, padding: "10px 24px", textAlign: "left", ...at(step) }}>
      <span style={{ width: 44, height: 44, borderRadius: 22, background: c.fill, display: "grid", placeItems: "center", flexShrink: 0 }}>
        {conversationMark(row.model, row.provider, 22)?.node ?? <KlideMark size={20} />}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 16, color: c.strong, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{row.title}</span>
          <span style={{ fontSize: 13, color: c.dim, flexShrink: 0 }}>{row.time}</span>
        </span>
        <span style={{ display: "block", fontSize: 14, color: row.waiting ? c.accent : c.subtle, marginTop: 2 }}>{row.meta}</span>
      </span>
    </Pressable>
  );
}

function Label({ children, step }: { children: ReactNode; step: number }) {
  return (
    <div className="rise" style={{ padding: "18px 24px 4px", fontSize: 13, color: c.dim, ...at(step) }}>
      {children}
    </div>
  );
}

function Threads() {
  return (
    <>
      <StatusBar />
      <div style={{ display: "flex", alignItems: "center", padding: "6px 20px 0 24px" }}>
        <div className="rise" style={{ flex: 1 }}>
          <div style={{ fontFamily: brand, fontSize: 30, fontWeight: 500, letterSpacing: -0.8 }}>Kit</div>
          <div style={{ fontSize: 14, color: c.subtle, marginTop: 2 }}>MacBook Pro · 2 running</div>
        </div>
        <Round label="Devices" style={at(1)}>
          <MoreGlyph />
        </Round>
      </div>
      <div style={{ flex: 1, overflow: "hidden", paddingTop: 6 }}>
        <Label step={2}>Now</Label>
        {NOW.map((row, i) => (
          <ThreadRow key={row.title} row={row} step={i + 3} />
        ))}
        <Label step={5}>Earlier</Label>
        {EARLIER.map((row, i) => (
          <ThreadRow key={row.title} row={row} step={i + 6} />
        ))}
      </div>
      <Composer placeholder="Ask Kit about any project" />
      <HomeBar />
    </>
  );
}

/* ── 4 · Conversation ────────────────────────────────────────────────────── */

function Header({ title, sub }: { title: string; sub: string }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "4px 20px 8px", flexShrink: 0 }}>
      <Back />
      <div style={{ flex: 1, minWidth: 0, textAlign: "center" }}>
        <div style={{ fontSize: 15, fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{title}</div>
        <div style={{ fontSize: 12, color: c.subtle, marginTop: 1 }}>{sub}</div>
      </div>
      <Round label="Model">
        <ProviderModelMark provider="anthropic" model="claude-opus-4-5" size={18} />
      </Round>
    </div>
  );
}

function UserTurn({ children }: { children: ReactNode }) {
  return (
    <div style={{ display: "flex", justifyContent: "flex-end" }}>
      <div style={{ maxWidth: "80%", background: c.fill, borderRadius: 22, padding: "11px 16px", fontSize: 16, lineHeight: 1.45 }}>{children}</div>
    </div>
  );
}

const prose: CSSProperties = { fontSize: 16, lineHeight: 1.55, letterSpacing: -0.1 };

function ConversationBody() {
  const initial = QUERY.get("resolved");
  const [resolved, setResolved] = useState<null | "applied" | "rejected">(initial === "applied" || initial === "rejected" ? initial : null);
  const closed = resolved !== null;

  return (
    <div style={{ flex: 1, overflow: "hidden", padding: "12px 20px 0" }}>
      <div className="rise">
        <UserTurn>The kept-turns count is off by one after a replay. Find it and fix it.</UserTurn>
      </div>

      <div className="fade" style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 14, color: c.dim, margin: "20px 0 8px", ...at(3) }}>
        Worked for 1m 12s
        <span style={{ display: "inline-flex", transform: "rotate(-90deg)" }}>
          <ChevronIcon size={11} />
        </span>
      </div>

      <div className="rise" style={{ ...prose, ...at(4) }}>
        Found it. <span style={{ fontFamily: mono, fontSize: 14 }}>effective_events</span> counts the marker itself as a kept turn.
      </div>

      <div className="rise" style={{ marginTop: 16, background: c.fill, borderRadius: 20, padding: 6, ...at(6) }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 10px 10px", fontSize: 13 }}>
          <span style={{ color: c.strong, fontWeight: 500 }}>compaction.rs</span>
          <span style={{ marginLeft: "auto", fontFamily: mono, fontSize: 12 }}>
            <span style={{ color: "var(--diff-add)" }}>+1</span> <span style={{ color: "var(--diff-remove)" }}>−1</span>
          </span>
        </div>
        <div style={{ background: c.paper, borderRadius: 14, overflow: "hidden", fontFamily: mono, fontSize: 12, lineHeight: 2 }}>
          <div style={{ padding: "0 12px", background: "var(--diff-remove-bg)" }}>− let kept = marker_index + 1;</div>
          <div style={{ padding: "0 12px", background: "var(--diff-add-bg)" }}>+ let kept = marker_index;</div>
        </div>
        <div className="collapse" data-closed={closed}>
          <div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, paddingTop: 6, opacity: closed ? 0 : 1, transition: "opacity var(--motion-fast) linear" }}>
              <Pill quiet height={44} onClick={() => setResolved("rejected")}>
                Reject
              </Pill>
              <Pill height={44} onClick={() => setResolved("applied")}>
                Apply
              </Pill>
            </div>
          </div>
        </div>
        {closed && (
          <div className="fade" style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 10px 6px", fontSize: 14, color: c.subtle, animationDelay: "120ms" }}>
            <span className="check-in" style={{ display: "inline-flex", color: resolved === "applied" ? c.accent : c.subtle, animationDelay: "160ms" }}>
              <CheckIcon size={14} />
            </span>
            {resolved === "applied" ? "Applied" : "Rejected — nothing written"}
          </div>
        )}
      </div>

      {closed && (
        <div className="rise" style={{ ...prose, marginTop: 18, animationDelay: "300ms" }}>
          {resolved === "applied" ? "Done. Say the word and I'll run the tests." : "Nothing written. The patch stays here if you change your mind."}
        </div>
      )}
    </div>
  );
}

function Conversation() {
  return (
    <>
      <StatusBar />
      <Header title="Fix the compaction marker" sub="KLIDE · Work" />
      <ConversationBody />
      <Composer placeholder="Reply to Kit" />
      <HomeBar />
    </>
  );
}

/* ── 5 · Model sheet ─────────────────────────────────────────────────────── */

type ModelRow = { provider: ProviderId; model: string; name: string; detail: string; action?: string };

const USABLE: { title: string; rows: ModelRow[] }[] = [
  {
    title: "Starred",
    rows: [
      { provider: "anthropic", model: "claude-opus-4-5", name: "Claude Opus", detail: "API · 200k" },
      { provider: "ollama", model: "llama3.1:8b", name: "Llama 3.1 8B", detail: "This Mac · loaded" },
    ],
  },
  {
    title: "This Mac",
    rows: [
      { provider: "ollama", model: "qwen3.5:9b", name: "Qwen 3.5 9B", detail: "Ollama · 32k" },
      { provider: "mlx", model: "gemma4-12b-mtp", name: "Gemma 4 12B", detail: "MLX · stopped", action: "Start" },
    ],
  },
  {
    title: "Subscriptions",
    rows: [
      { provider: "claude-code", model: "default", name: "Claude Code", detail: "Max" },
      { provider: "codex", model: "default", name: "Codex", detail: "Pro" },
    ],
  },
];

function ModelSheet() {
  const [picked, setPicked] = useState("claude-opus-4-5");
  const [folded, setFolded] = useState(true);
  const sheet = useSheetDrag();
  return (
    <div style={{ flex: 1, position: "relative", overflow: "hidden", display: "flex", flexDirection: "column" }}>
      <StatusBar />
      <Header title="Fix the compaction marker" sub="KLIDE · Work" />
      <ConversationBody />
      <div className="scrim-in" style={{ position: "absolute", inset: 0, background: "var(--modal-scrim)" }} />

      <div className="sheet-in" style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: "80%", display: "flex", flexDirection: "column" }}>
        <div style={{ flex: 1, minHeight: 0, background: c.paper, borderRadius: "32px 32px 0 0", display: "flex", flexDirection: "column", ...sheet.style }}>
          <div {...sheet.handlers} className="grab" style={{ padding: "12px 0 6px", display: "grid", placeItems: "center" }}>
            <Grabber />
          </div>
          <div style={{ padding: "8px 24px 4px", textAlign: "center" }}>
            <div style={{ fontSize: 17, fontWeight: 500 }}>Model</div>
            <div style={{ fontSize: 13, color: c.subtle, marginTop: 3 }}>Only what can answer right now</div>
          </div>
          <div style={{ flex: 1, minHeight: 0, overflow: "hidden", padding: "4px 16px 0" }}>
            {USABLE.map((group, gi) => (
              <div key={group.title} className="rise" style={at(gi + 1)}>
                <div style={{ padding: "14px 8px 6px", fontSize: 13, color: c.dim }}>{group.title}</div>
                <div style={{ background: c.fill, borderRadius: 20, padding: 4 }}>
                  {group.rows.map((row) => (
                    <Pressable
                      row
                      key={row.model}
                      label={row.name}
                      onClick={() => !row.action && setPicked(row.model)}
                      style={{ width: "100%", display: "flex", alignItems: "center", gap: 12, padding: "9px 12px", textAlign: "left", borderRadius: 16 }}
                    >
                      <ProviderModelMark provider={row.provider} model={row.model} size={22} />
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: "block", fontSize: 15, color: c.strong }}>{row.name}</span>
                        <span style={{ display: "block", fontSize: 13, color: c.subtle, marginTop: 1 }}>{row.detail}</span>
                      </span>
                      {row.action ? (
                        <span style={{ fontSize: 14, fontWeight: 500, color: c.accent }}>{row.action}</span>
                      ) : picked === row.model ? (
                        <span className="check-in" style={{ display: "inline-flex", color: c.strong }}>
                          <CheckIcon size={15} />
                        </span>
                      ) : null}
                    </Pressable>
                  ))}
                </div>
              </div>
            ))}
            <Pressable row onClick={() => setFolded(!folded)} style={{ display: "flex", alignItems: "center", gap: 6, padding: "16px 8px 8px", fontSize: 13, color: c.subtle }}>
              <span style={{ display: "inline-flex", transform: folded ? "rotate(-90deg)" : "none", transition: "transform var(--motion-med) var(--ease-out)" }}>
                <ChevronIcon size={11} />
              </span>
              3 not usable now
            </Pressable>
          </div>
          <HomeBar />
        </div>
      </div>
    </div>
  );
}

/* ── 6 · A clip from Mail ────────────────────────────────────────────────── */

const ASK = "The Pay button spins forever on Safari. Find the cause and fix it, and ask me before running the tests.";

function Clip() {
  const [sent, setSent] = useState(QUERY.get("sent") === "1");
  return (
    <>
      <StatusBar />
      <Header title="New conversation" sub="KLIDE · Work" />
      {sent ? (
        <div style={{ flex: 1, padding: "12px 20px 0" }}>
          <div className="rise" style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 6, marginBottom: 8, fontSize: 13, color: c.subtle }}>
            <MailGlyph size={14} /> Re: Checkout fails on Safari
          </div>
          <div className="rise" style={at(1)}>
            <UserTurn>{ASK}</UserTurn>
          </div>
          <div className="fade" style={{ marginTop: 20, fontSize: 14, color: c.dim, animationDelay: "240ms" }}>
            Reading the mail on your Mac…
          </div>
        </div>
      ) : (
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "0 40px 40px", textAlign: "center" }}>
          <div className="pop" style={{ width: 56, height: 56, borderRadius: 28, background: c.fill, display: "grid", placeItems: "center", color: c.strong }}>
            <MailGlyph size={22} />
          </div>
          <div className="rise" style={{ fontSize: 20, fontWeight: 500, letterSpacing: -0.3, marginTop: 18, ...at(2) }}>
            From Mail
          </div>
          <div className="rise" style={{ fontSize: 14, lineHeight: 1.5, color: c.subtle, marginTop: 8, ...at(3) }}>
            Nothing reaches your Mac until you send.
          </div>
        </div>
      )}
      {sent ? (
        <Composer placeholder="Reply to Kit" />
      ) : (
        <Composer active onSend={() => setSent(true)}>
          <div className="pop" style={{ display: "inline-flex", alignItems: "center", gap: 7, padding: "6px 10px", borderRadius: 12, background: c.fill, fontSize: 13, color: c.strong, maxWidth: "100%", ...at(4) }}>
            <MailGlyph size={14} />
            <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>Re: Checkout fails on Safari</span>
          </div>
          <div style={{ fontSize: 16, lineHeight: 1.45, color: c.strong, margin: "10px 8px 6px 0" }}>{ASK}</div>
        </Composer>
      )}
      <HomeBar />
    </>
  );
}

/* ── page ────────────────────────────────────────────────────────────────── */

const FRAMES: { title: string; dark?: boolean; node: ReactNode }[] = [
  { title: "Meet Kit", node: <Welcome /> },
  { title: "Pair", dark: true, node: <PairSheet /> },
  { title: "Threads", node: <Threads /> },
  { title: "Conversation", node: <Conversation /> },
  { title: "Model", node: <ModelSheet /> },
  { title: "A clip from Mail", node: <Clip /> },
];

function Page() {
  const only = Number(QUERY.get("frame"));
  const zoom = Number(QUERY.get("zoom")) || 1;
  const [take, setTake] = useState(0);
  if (only >= 1 && only <= FRAMES.length) {
    const frame = FRAMES[only - 1];
    return (
      <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", fontFamily: ui }}>
        <div style={{ zoom }}>
          <Phone bare dark={frame.dark} title={frame.title}>
            {frame.node}
          </Phone>
        </div>
      </main>
    );
  }
  return (
    <main style={{ fontFamily: ui, padding: "56px 32px 80px", color: c.strong }}>
      <header style={{ maxWidth: 1250, margin: "0 auto 48px", display: "flex", alignItems: "flex-end", gap: 16 }}>
        <div style={{ flex: 1 }}>
          <h1 style={{ fontFamily: brand, fontSize: 28, fontWeight: 500, letterSpacing: -0.7, margin: 0 }}>Klide on the phone</h1>
          <p style={{ fontSize: 14, color: c.subtle, margin: "6px 0 0" }}>Six screens from docs/MOBILE_APP.md.</p>
        </div>
        <Pressable onClick={() => setTake(take + 1)} style={{ height: 36, padding: "0 16px", borderRadius: 18, background: c.paper, boxShadow: "inset 0 0 0 1px var(--border)", fontSize: 13 }}>
          Replay
        </Pressable>
      </header>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "56px 40px", justifyContent: "center", maxWidth: 1300, margin: "0 auto" }}>
        {FRAMES.map((frame) => (
          <Phone key={`${frame.title}-${take}`} dark={frame.dark} title={frame.title}>
            {frame.node}
          </Phone>
        ))}
      </div>
    </main>
  );
}

document.documentElement.dataset.theme = "klide-light";
createRoot(document.getElementById("root")!).render(<Page />);
