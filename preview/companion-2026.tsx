// Klide companion, redrawn against the phone conventions of late 2026.
//
// What it takes from where:
// - iOS 26 Liquid Glass: controls are a layer that floats over content. The
//   tab bar hovers and shrinks on scroll; a "now playing" accessory rides on
//   top of it (here: what is running on your machines).
// - ChatGPT / Claude (Nov 2026 redesigns): the history drawer is gone, the
//   app opens on a bottom tab bar, compose is one tap away from any tab.
// - Orca Mobile: the phone is a thin client — code, shells and agents stay on
//   the machine. Pair over Tailscale, dictate, review and ship changes.
// - Live Activities: a turn waiting on you lives on the Lock Screen and in
//   the Dynamic Island, so answering does not mean opening the app.
//
// Klide's own rules still win: no chips, no status dots, no gradients, the
// arrow cursor, fades without bounce, state carried by type.
//
// Browser-only fixture. `?frame=1…8` shows one screen, `&theme=dark` the
// dark tokens, `&scrolled=1` the tab bar in its minimized state.
import { useState, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";
import "./mobile-app.css";
import { KlideMark } from "../src/components/ai/icons";
import { PixelNature } from "../src/components/PixelNature";
import { ProviderModelMark, conversationMark } from "../src/modelIdentity";
import { CheckIcon, ChevronIcon, GitIcon, MachineIcon, NeedsYouIcon, SearchIcon, SendIcon, ThisMacIcon } from "../src/icons";
import type { ProviderId } from "../src/agent/types";

const QUERY = new URLSearchParams(location.search);
if (QUERY.get("theme")) document.documentElement.dataset.theme = QUERY.get("theme")!;

const c = {
  strong: "var(--fg-strong)",
  subtle: "var(--fg-subtle)",
  dim: "var(--fg-dim)",
  accent: "var(--accent-strong)",
  paper: "var(--bg-elevated)",
  fill: "var(--bg)",
  border: "var(--border)",
};
const ui = "var(--font-ui)";
const mono = "var(--font-mono)";
const brand = '"Inter", var(--font-ui)';

/** The one soft lift for anything that floats. */
const FLOAT = "0 1px 2px rgba(28, 28, 28, 0.05), 0 6px 20px rgba(28, 28, 28, 0.06)";
/** Liquid Glass, Klide-quiet: paper at 72%, blurred, a hairline, the soft lift. */
const GLASS: CSSProperties = {
  background: "color-mix(in srgb, var(--bg-elevated) 72%, transparent)",
  backdropFilter: "blur(22px) saturate(1.6)",
  WebkitBackdropFilter: "blur(22px) saturate(1.6)",
  // A 5% ink edge: invisible on white, it is what keeps glass visible on dark.
  boxShadow: `inset 0 0 0 0.5px color-mix(in srgb, var(--fg-strong) 5%, transparent), ${FLOAT}`,
};
/** Large titles: regular weight, tight, never bold — the premium tell is restraint. */
const TITLE: CSSProperties = { fontFamily: brand, fontSize: 30, fontWeight: 500, letterSpacing: -0.8 };
const at = (step: number): CSSProperties => ({ animationDelay: `${Math.min(step, 6) * 30}ms` });
/** The paper-on-dark Klide mark, for surfaces that are always dark (Lock Screen, Island). */
const DarkMark = ({ size }: { size: number }) => <img src="/klide-logo-dark.svg" width={size} height={size} alt="" style={{ display: "block" }} />;
const prose: CSSProperties = { fontSize: 16, lineHeight: 1.55, letterSpacing: -0.1 };

/* ── primitives ──────────────────────────────────────────────────────────── */

function Press({ children, onClick, style, row, label, className = "" }: { children: ReactNode; onClick?: () => void; style?: CSSProperties; row?: boolean; label?: string; className?: string }) {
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
      style={{ fontFamily: ui, border: "none", background: "transparent", color: "inherit", padding: 0, cursor: "default", ...style }}
    >
      {children}
    </button>
  );
}

function Round({ children, label, style, glass = true }: { children: ReactNode; label: string; style?: CSSProperties; glass?: boolean }) {
  return (
    <Press label={label} style={{ width: 44, height: 44, borderRadius: 22, display: "grid", placeItems: "center", color: c.strong, flexShrink: 0, ...(glass ? GLASS : { background: c.fill }), ...style }}>
      {children}
    </Press>
  );
}

function Pill({ children, quiet, height = 50, onClick, style }: { children: ReactNode; quiet?: boolean; height?: number; onClick?: () => void; style?: CSSProperties }) {
  return (
    <Press
      onClick={onClick}
      style={{
        width: "100%",
        height,
        borderRadius: height / 2,
        background: quiet ? c.fill : "var(--control-primary-bg)",
        color: quiet ? c.strong : "var(--control-primary-fg)",
        fontSize: 16,
        fontWeight: 500,
        ...style,
      }}
    >
      {children}
    </Press>
  );
}

const Chevron = ({ dir = "right", size = 11 }: { dir?: "right" | "left" | "down"; size?: number }) => (
  <span style={{ display: "inline-flex", transform: dir === "right" ? "rotate(-90deg)" : dir === "left" ? "rotate(90deg)" : "none" }}>
    <ChevronIcon size={size} />
  </span>
);

/* ── glyphs that are phone-only ──────────────────────────────────────────── */

const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" } as const;

const Plus = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
    <path d="M12 5v14M5 12h14" />
  </svg>
);
const Mic = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
  </svg>
);
const Compose = () => (
  <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
    <path d="M12 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V12" />
    <path d="M17.6 3.6a1.9 1.9 0 0 1 2.8 2.8L12 14.8l-3.6.8.8-3.6 8.4-8.4Z" />
  </svg>
);
const Chats = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
    <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 3.5V17A2.5 2.5 0 0 1 4 14.5v-8Z" />
  </svg>
);
const More = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    <circle cx="3" cy="8" r="1.4" />
    <circle cx="8" cy="8" r="1.4" />
    <circle cx="13" cy="8" r="1.4" />
  </svg>
);
const Bolt = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
    <path d="M13 3 5 13.5h6L10 21l8-10.5h-6L13 3Z" />
  </svg>
);

/* ── phone chrome ────────────────────────────────────────────────────────── */

function StatusBar({ color = c.strong, island }: { color?: string; island?: ReactNode }) {
  return (
    <div style={{ height: 54, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 30px 0 38px", color, position: "relative", zIndex: 5 }}>
      <span style={{ fontSize: 16, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>9:41</span>
      <div style={{ position: "absolute", left: "50%", top: 11, transform: "translateX(-50%)" }}>{island ?? <Island />}</div>
      <svg width="68" height="12" viewBox="0 0 68 12" aria-hidden="true" fill="currentColor">
        {[4, 6.5, 9, 11.5].map((h, i) => (
          <rect key={i} x={i * 4.6} y={12 - h} width="3" height={h} rx="1" />
        ))}
        <path d="M30 11.2a1.3 1.3 0 1 0 0-2.6 1.3 1.3 0 0 0 0 2.6Z" />
        <path d="M25.6 6.1a6.2 6.2 0 0 1 8.8 0M23.2 3.4a9.6 9.6 0 0 1 13.6 0" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" />
        <rect x="41.7" y="1.2" width="22" height="10.6" rx="3" stroke="currentColor" strokeOpacity="0.4" fill="none" />
        <rect x="43.4" y="2.9" width="16" height="7.2" rx="1.7" />
      </svg>
    </div>
  );
}

/** The Dynamic Island. With `live`, a running turn sits in it: mark left, time right. */
function Island({ live }: { live?: boolean }) {
  return (
    <div style={{ height: 34, width: live ? 200 : 122, borderRadius: 17, background: "#000", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 12px", color: "#EDEFEC" }}>
      {live && (
        <>
          <span style={{ width: 20, height: 20, borderRadius: 10, background: "#1F1F1C", display: "grid", placeItems: "center" }}>
            <DarkMark size={12} />
          </span>
          <span style={{ fontSize: 12, fontVariantNumeric: "tabular-nums", color: "#C9A86A" }}>Needs you</span>
        </>
      )}
    </div>
  );
}

function HomeBar({ color = c.strong }: { color?: string }) {
  return (
    <div style={{ height: 26, flexShrink: 0, display: "grid", placeItems: "end center", paddingBottom: 8, position: "relative", zIndex: 5 }}>
      <span style={{ width: 134, height: 5, borderRadius: 3, background: color, opacity: 0.85 }} />
    </div>
  );
}

function Phone({ title, note, children, bg = c.paper }: { title: string; note: string; children: ReactNode; bg?: string }) {
  return (
    <figure style={{ margin: 0, display: "grid", gap: 14, justifyItems: "center", width: 390 }}>
      <div
        style={{
          width: 390,
          height: 844,
          borderRadius: 54,
          background: bg,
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
      <figcaption style={{ textAlign: "center" }}>
        <div style={{ fontSize: 14, color: c.strong, fontWeight: 500 }}>{title}</div>
        <div style={{ fontSize: 13, color: c.subtle, marginTop: 4, lineHeight: 1.45 }}>{note}</div>
      </figcaption>
    </figure>
  );
}

/* ── the floating tab bar + its accessory ────────────────────────────────── */

type Tab = "chats" | "inbox" | "machines";

function TabBar({ active, minimized }: { active: Tab; minimized?: boolean }) {
  const tabs: { id: Tab; label: string; icon: ReactNode }[] = [
    { id: "chats", label: "Chats", icon: <Chats /> },
    { id: "inbox", label: "Needs you", icon: <NeedsYouIcon size={21} /> },
    { id: "machines", label: "Machines", icon: <MachineIcon size={21} /> },
  ];
  const shown = minimized ? tabs.filter((t) => t.id === active) : tabs;
  return (
    <div style={{ position: "absolute", left: 16, right: 16, bottom: 30, zIndex: 4, display: "flex", flexDirection: "column", gap: 8 }}>
      <RunningAccessory minimized={minimized} />
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <div style={{ ...GLASS, height: 62, borderRadius: 31, padding: 4, display: "flex", flex: minimized ? "0 0 auto" : 1, transition: "flex var(--motion-slow) var(--ease-soft)" }}>
          {shown.map((t) => {
            const on = t.id === active;
            return (
              <Press
                key={t.id}
                label={t.label}
                style={{
                  flex: 1,
                  minWidth: 72,
                  borderRadius: 27,
                  display: "grid",
                  placeItems: "center",
                  alignContent: "center",
                  gap: 3,
                  color: on ? c.strong : c.subtle,
                  background: on ? "var(--bg-hover)" : "transparent",
                  position: "relative",
                }}
              >
                {t.icon}
                <span style={{ fontSize: 10.5, fontWeight: on ? 600 : 500 }}>
                  {t.label}
                  {t.id === "inbox" && !minimized && <span style={{ color: c.accent }}> 1</span>}
                </span>
              </Press>
            );
          })}
        </div>
        {/* iOS 26 sets the search / compose action apart from the tabs. */}
        <div style={{ flex: minimized ? 1 : "0 0 auto", display: "flex", justifyContent: "flex-end" }}>
          <Press label="New conversation" style={{ ...GLASS, width: 62, height: 62, borderRadius: 31, display: "grid", placeItems: "center", color: c.strong }}>
            <Compose />
          </Press>
        </div>
      </div>
    </div>
  );
}

/** The mini-player slot: what your machines are doing right now. */
function RunningAccessory({ minimized }: { minimized?: boolean }) {
  return (
    <Press row label="Running now" style={{ ...GLASS, height: 48, borderRadius: 24, display: "flex", alignItems: "center", gap: 10, padding: "0 16px 0 8px", textAlign: "left", width: "100%" }}>
      <span style={{ width: 24, display: "grid", placeItems: "center", flexShrink: 0, marginLeft: 6 }}>
        <ProviderModelMark provider="claude-code" model="default" size={18} />
      </span>
      <span style={{ flex: 1, minWidth: 0, fontSize: 14, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        <span style={{ color: c.strong }}>Benchmark qwen3.5 tool calls</span>
        {!minimized && <span style={{ color: c.subtle }}> · klide-vps</span>}
      </span>
      <span style={{ fontSize: 13, color: c.subtle, fontVariantNumeric: "tabular-nums" }}>4:12</span>
    </Press>
  );
}

/* ── Meet Kit ──────────────────────────────────────────────────────────── */

function MeetKit() {
  return (
    <>
      <StatusBar />
      <div style={{ display: "flex", justifyContent: "flex-end", padding: "4px 16px 0" }}>
        <Round label="More" style={at(1)}>
          <More />
        </Round>
      </div>
      <div className="rise" style={{ textAlign: "center", marginTop: 36, fontFamily: brand, fontSize: 26, fontWeight: 400, letterSpacing: -0.5, ...at(2) }}>
        Meet Kit
      </div>
      <div style={{ flex: 1, display: "grid", placeItems: "center", paddingBottom: 40 }}>
        <div className="pop" style={at(4)}>
          <KlideMark size={96} />
        </div>
      </div>
      <div className="rise" style={{ padding: "0 24px 14px", ...at(6) }}>
        <Pill height={54}>Next</Pill>
      </div>
      <HomeBar />
    </>
  );
}

/* ── Pair ──────────────────────────────────────────────────────────────── */

function PairIntro() {
  const ink = "#EDEFEC";
  return (
    <div style={{ flex: 1, position: "relative", background: "#11110F", color: ink, display: "flex", flexDirection: "column" }}>
      <div style={{ position: "absolute", inset: "0 0 300px" }}>
        <PixelNature className="film" order="moonsea" speed={0.5} />
      </div>
      <div style={{ position: "relative" }}>
        <StatusBar color={ink} />
      </div>
      <div style={{ flex: 1 }} />
      <div className="sheet-in" style={{ position: "relative", background: "#11110F", borderRadius: "36px 36px 0 0", padding: "10px 24px 0", display: "flex", flexDirection: "column", alignItems: "center" }}>
        <span style={{ width: 36, height: 5, borderRadius: 3, background: ink, opacity: 0.25 }} />
        <span className="pop" style={{ marginTop: 26, ...at(2) }}>
          <DarkMark size={28} />
        </span>
        <div className="rise" style={{ fontSize: 19, fontWeight: 500, letterSpacing: -0.3, marginTop: 14, ...at(3) }}>
          Pair with your Mac
        </div>
        <div className="rise" style={{ fontSize: 14, lineHeight: 1.5, opacity: 0.55, marginTop: 6, textAlign: "center", ...at(4) }}>
          In Klide, open Settings › Phone
          <br />
          and scan the code.
        </div>
        <div className="rise" style={{ width: "100%", marginTop: 26, ...at(5) }}>
          <Pill height={52} style={{ background: ink, color: "#11110F" }}>
            Open camera
          </Pill>
        </div>
        <div style={{ fontSize: 14, opacity: 0.55, padding: "16px 0 6px" }}>Type a code instead</div>
        <HomeBar color={ink} />
      </div>
    </div>
  );
}

/* ── 1 · Chats ───────────────────────────────────────────────────────────── */

type Row = { title: string; meta: string; time: string; provider: ProviderId; model: string; waiting?: boolean; where: string };
const NEEDS: Row[] = [{ title: "Fix the compaction marker replay", meta: "Run cargo test -p klide?", time: "now", provider: "anthropic", model: "claude-opus-4-5", waiting: true, where: "This Mac" }];
const RUNNING: Row[] = [{ title: "Benchmark qwen3.5 tool calls", meta: "Working · step 14", time: "4m", provider: "claude-code", model: "default", where: "klide-vps" }];
const EARLIER: Row[] = [
  { title: "Release notes for 0.8.2", meta: "Done · 3 files changed", time: "2h", provider: "codex", model: "default", where: "This Mac" },
  { title: "Why is the sheet surface slow?", meta: "Answered", time: "Yesterday", provider: "ollama", model: "qwen3.5:9b", where: "This Mac" },
  { title: "Draft the Orb comparison", meta: "Answered", time: "Fri", provider: "openrouter", model: "deepseek/deepseek-v3.2", where: "klide-vps" },
  { title: "Night shift: flaky daemon test", meta: "PR #805 merged", time: "Thu", provider: "claude-code", model: "default", where: "klide-vps" },
];

function ChatRow({ row, step }: { row: Row; step: number }) {
  return (
    <Press row className="rise" label={row.title} style={{ width: "100%", display: "flex", alignItems: "center", gap: 14, padding: "10px 20px", textAlign: "left", ...at(step) }}>
      <span style={{ width: 28, display: "grid", placeItems: "center", flexShrink: 0 }}>
        {conversationMark(row.model, row.provider, 24)?.node ?? <KlideMark size={22} />}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 16, color: c.strong, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{row.title}</span>
          <span style={{ fontSize: 13, color: c.dim, flexShrink: 0 }}>{row.time}</span>
        </span>
        <span style={{ display: "block", fontSize: 14, marginTop: 2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          <span style={{ color: row.waiting ? c.accent : c.subtle }}>{row.meta}</span>
          <span style={{ color: c.dim }}> · {row.where}</span>
        </span>
      </span>
    </Press>
  );
}

function Label({ children, step }: { children: ReactNode; step: number }) {
  return (
    <div className="rise" style={{ padding: "16px 20px 4px", fontSize: 13, color: c.dim, ...at(step) }}>
      {children}
    </div>
  );
}

function ChatsScreen() {
  const minimized = QUERY.get("scrolled") === "1";
  return (
    <>
      <StatusBar />
      <div style={{ display: "flex", alignItems: "center", padding: "6px 16px 0 20px", gap: 10 }}>
        <div className="rise" style={{ flex: 1, ...TITLE }}>
          Chats
        </div>
        <Round label="Search" style={at(1)}>
          <SearchIcon size={17} />
        </Round>
        <Round label="Profile" style={at(2)}>
          <KlideMark size={18} />
        </Round>
      </div>
      <div style={{ flex: 1, overflow: "hidden", paddingTop: 4 }}>
        <Label step={2}>Needs you</Label>
        {NEEDS.map((r, i) => (
          <ChatRow key={r.title} row={r} step={i + 3} />
        ))}
        <Label step={4}>Running</Label>
        {RUNNING.map((r, i) => (
          <ChatRow key={r.title} row={r} step={i + 5} />
        ))}
        <Label step={5}>Earlier</Label>
        {EARLIER.map((r, i) => (
          <ChatRow key={r.title} row={r} step={i + 6} />
        ))}
      </div>
      <TabBar active="chats" minimized={minimized} />
      <HomeBar />
    </>
  );
}

/* ── 2 · Conversation ────────────────────────────────────────────────────── */

function GlassHeader({ title, sub }: { title: string; sub: ReactNode }) {
  return (
    <div style={{ position: "absolute", top: 54, left: 0, right: 0, zIndex: 4, display: "flex", alignItems: "center", gap: 10, padding: "4px 16px" }}>
      <Round label="Back">
        <Chevron dir="left" size={16} />
      </Round>
      {/* The title is the switch: tap for model, machine and mode. */}
      <Press label="Conversation settings" style={{ ...GLASS, flex: 1, minWidth: 0, height: 44, borderRadius: 22, padding: "0 16px", display: "grid", alignContent: "center", textAlign: "center" }}>
        <span style={{ fontSize: 14, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{title}</span>
        <span style={{ fontSize: 11.5, color: c.subtle, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 4 }}>
          {sub} <Chevron dir="down" size={9} />
        </span>
      </Press>
      <Round label="More">
        <More />
      </Round>
    </div>
  );
}

function UserTurn({ children }: { children: ReactNode }) {
  return (
    <div style={{ display: "flex", justifyContent: "flex-end" }}>
      <div style={{ maxWidth: "82%", background: c.fill, borderRadius: 22, padding: "11px 16px", ...prose }}>{children}</div>
    </div>
  );
}

function Composer({ placeholder, glass }: { placeholder: string; glass?: boolean }) {
  return (
    <div style={{ position: "absolute", left: 12, right: 12, bottom: 30, zIndex: 4 }}>
      <div style={{ ...(glass ? GLASS : { background: c.paper, boxShadow: `inset 0 0 0 1px var(--border), ${FLOAT}` }), borderRadius: 28, padding: 6, display: "flex", alignItems: "center", gap: 4 }}>
        <span style={{ width: 40, height: 40, borderRadius: 20, display: "grid", placeItems: "center", color: c.subtle, background: c.fill }}>
          <Plus />
        </span>
        <span style={{ flex: 1, minWidth: 0, fontSize: 16, color: c.dim, paddingLeft: 8 }}>{placeholder}</span>
        <span style={{ width: 40, height: 40, display: "grid", placeItems: "center", color: c.subtle }}>
          <Mic />
        </span>
        <span style={{ width: 40, height: 40, borderRadius: 20, display: "grid", placeItems: "center", background: "var(--control-primary-bg)", color: "var(--control-primary-fg)" }}>
          <SendIcon size={16} />
        </span>
      </div>
    </div>
  );
}

function ConversationScreen() {
  const [answer, setAnswer] = useState<null | "allow" | "deny">(null);
  return (
    <>
      <StatusBar />
      <GlassHeader title="Fix the compaction marker replay" sub={<>Claude Opus · This Mac · Work</>} />
      <div style={{ flex: 1, overflow: "hidden", padding: "70px 20px 0" }}>
        <div className="rise">
          <UserTurn>The kept-turns count is off by one after a replay. Find it, fix it, and run the tests.</UserTurn>
        </div>
        <div className="fade" style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 14, color: c.dim, margin: "20px 0 8px", ...at(2) }}>
          Worked for 1m 12s · read 6 files <Chevron />
        </div>
        <div className="rise" style={{ ...prose, ...at(3) }}>
          Found it. <span style={{ fontFamily: mono, fontSize: 14 }}>effective_events</span> counted the marker itself as a kept turn. Fixed in one line:
        </div>
        <div className="rise" style={{ marginTop: 14, background: c.fill, borderRadius: 20, padding: 6, ...at(4) }}>
          <div style={{ display: "flex", alignItems: "center", padding: "6px 10px 8px", fontSize: 13 }}>
            <span style={{ fontWeight: 500 }}>agent/compaction.rs</span>
            <span style={{ marginLeft: "auto", fontFamily: mono, fontSize: 12 }}>
              <span style={{ color: "var(--diff-add)" }}>+1</span> <span style={{ color: "var(--diff-remove)" }}>−1</span>
            </span>
          </div>
          <div style={{ background: c.paper, borderRadius: 14, overflow: "hidden", fontFamily: mono, fontSize: 12, lineHeight: 2 }}>
            <div style={{ padding: "0 12px", background: "var(--diff-remove-bg)" }}>− let kept = marker_index + 1;</div>
            <div style={{ padding: "0 12px", background: "var(--diff-add-bg)" }}>+ let kept = marker_index;</div>
          </div>
        </div>
        {/* The ask. Inline, where it happened; the same card is on the Lock Screen. */}
        <div className="rise" style={{ marginTop: 16, borderRadius: 20, background: c.fill, padding: 14, ...at(5) }}>
          <div style={{ fontSize: 13, color: answer ? c.subtle : c.accent }}>{answer ? (answer === "allow" ? "Allowed once" : "Denied") : "Kit wants to run"}</div>
          <div style={{ fontFamily: mono, fontSize: 13, marginTop: 6, color: c.strong }}>cargo test -p klide compaction</div>
          <div className="collapse" data-closed={answer !== null}>
            <div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, paddingTop: 12 }}>
                <Pill quiet height={42} style={{ background: c.paper }} onClick={() => setAnswer("deny")}>
                  Deny
                </Pill>
                <Pill height={42} onClick={() => setAnswer("allow")}>
                  Allow once
                </Pill>
              </div>
            </div>
          </div>
        </div>
      </div>
      <Composer placeholder="Reply to Kit" glass />
      <HomeBar />
    </>
  );
}

/* ── 3 · Lock Screen ─────────────────────────────────────────────────────── */

function LockScreen() {
  const ink = "#EDEFEC";
  return (
    <div data-theme="dark" style={{ flex: 1, position: "relative", display: "flex", flexDirection: "column", color: ink }}>
      <div style={{ position: "absolute", inset: 0 }}>
        <PixelNature className="film" order="moonsea" speed={0.4} />
      </div>
      <div style={{ position: "relative", display: "flex", flexDirection: "column", flex: 1 }}>
        <StatusBar color={ink} island={<Island live />} />
        <div style={{ textAlign: "center", marginTop: 18 }}>
          <div style={{ fontSize: 17, fontWeight: 500, opacity: 0.85 }}>Wednesday 16 December</div>
          <div style={{ fontFamily: brand, fontSize: 92, fontWeight: 600, letterSpacing: -3, lineHeight: 1, marginTop: 4 }}>9:41</div>
        </div>
        <div style={{ flex: 1 }} />
        {/* The Live Activity: the run, its ask, two answers. */}
        <div className="rise" style={{ margin: "0 12px", borderRadius: 28, padding: 16, background: "rgba(17, 17, 15, 0.62)", backdropFilter: "blur(24px) saturate(1.4)", WebkitBackdropFilter: "blur(24px) saturate(1.4)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ width: 30, height: 30, borderRadius: 15, background: "#1F1F1C", display: "grid", placeItems: "center" }}>
              <DarkMark size={16} />
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 600 }}>Kit needs you</div>
              <div style={{ fontSize: 12.5, opacity: 0.6, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>Compaction marker replay · This Mac</div>
            </div>
            <span style={{ fontSize: 12.5, opacity: 0.6, fontVariantNumeric: "tabular-nums" }}>1m 12s</span>
          </div>
          <div style={{ fontFamily: mono, fontSize: 13, marginTop: 12, padding: "10px 12px", borderRadius: 14, background: "rgba(237, 239, 236, 0.08)" }}>cargo test -p klide compaction</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 10 }}>
            <Pill height={40} style={{ background: "rgba(237, 239, 236, 0.12)", color: ink, fontSize: 15 }}>
              Deny
            </Pill>
            <Pill height={40} style={{ background: ink, color: "#11110F", fontSize: 15 }}>
              Allow once
            </Pill>
          </div>
        </div>
        <div className="rise" style={{ margin: "8px 12px 0", borderRadius: 22, padding: "12px 14px", display: "flex", gap: 10, alignItems: "center", background: "rgba(17, 17, 15, 0.5)", backdropFilter: "blur(24px)", WebkitBackdropFilter: "blur(24px)", ...at(2) }}>
          <span style={{ width: 30, display: "grid", placeItems: "center" }}>
            <ProviderModelMark provider="claude-code" model="default" size={20} />
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 600 }}>Night shift finished</div>
            <div style={{ fontSize: 12.5, opacity: 0.6, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>PR #868 is ready for review · klide-vps</div>
          </div>
          <span style={{ fontSize: 12.5, opacity: 0.6 }}>6:02</span>
        </div>
        <div style={{ height: 40 }} />
        <HomeBar color={ink} />
      </div>
    </div>
  );
}

/* ── 4 · Pair a Mac ──────────────────────────────────────────────────────── */

function PairScreen() {
  const ink = "#EDEFEC";
  const corner = (r: number): CSSProperties => ({ position: "absolute", width: 34, height: 34, borderColor: ink, borderStyle: "solid", borderWidth: 0, transform: `rotate(${r}deg)`, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 14 });
  return (
    <div style={{ flex: 1, position: "relative", background: "#0B0B0A", display: "flex", flexDirection: "column", color: ink }}>
      {/* A camera view, drawn: a dim laptop screen with the Settings › Phone QR on it. */}
      <div style={{ position: "absolute", left: 40, right: 40, top: 150, height: 300, borderRadius: 18, background: "#1A1A18", opacity: 0.9 }} />
      <StatusBar color={ink} />
      <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 16px", position: "relative" }}>
        <Press label="Close" style={{ width: 44, height: 44, borderRadius: 22, display: "grid", placeItems: "center", color: ink, background: "rgba(237, 239, 236, 0.12)", backdropFilter: "blur(20px)", WebkitBackdropFilter: "blur(20px)" }}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" {...stroke}><path d="M2 2l10 10M12 2 2 12" /></svg>
        </Press>
      </div>
      <div style={{ position: "relative", textAlign: "center", marginTop: 6, fontSize: 15, opacity: 0.8 }}>Point at the code in Klide › Settings › Phone</div>
      <div style={{ position: "relative", margin: "40px auto 0", width: 220, height: 220 }}>
        <span style={{ ...corner(0), left: 0, top: 0 }} />
        <span style={{ ...corner(90), right: 0, top: 0 }} />
        <span style={{ ...corner(180), right: 0, bottom: 0 }} />
        <span style={{ ...corner(270), left: 0, bottom: 0 }} />
        <FakeQr />
      </div>
      <div style={{ flex: 1 }} />
      {/* VisionKit found it: confirm the machine by name before anything is trusted. */}
      <div className="sheet-in" style={{ position: "relative", background: c.paper, color: c.strong, borderRadius: "36px 36px 0 0", padding: "12px 24px 0", display: "flex", flexDirection: "column", alignItems: "center" }}>
        <span style={{ width: 36, height: 5, borderRadius: 3, background: c.dim, opacity: 0.5 }} />
        <span className="pop" style={{ width: 52, height: 52, borderRadius: 26, background: c.fill, display: "grid", placeItems: "center", marginTop: 18 }}>
          <ThisMacIcon size={24} />
        </span>
        <div style={{ fontSize: 20, fontWeight: 600, letterSpacing: -0.3, marginTop: 14 }}>Pair with MacBook Pro?</div>
        <div style={{ fontSize: 14, color: c.subtle, marginTop: 6, textAlign: "center", lineHeight: 1.5 }}>
          Over your tailnet only. Klide keeps the agents,
          <br />
          the phone keeps a key for 30 days.
        </div>
        <div style={{ width: "100%", marginTop: 22, display: "grid", gap: 8 }}>
          <Pill>Pair</Pill>
          <div style={{ textAlign: "center", fontSize: 15, color: c.subtle, padding: "8px 0" }}>Not my Mac</div>
        </div>
        <HomeBar />
      </div>
    </div>
  );
}

function FakeQr() {
  // A deterministic dot field — enough to read as a QR, not a real one.
  const n = 21;
  const cells: ReactNode[] = [];
  const finder = (x: number, y: number) => (x < 7 && y < 7) || (x >= n - 7 && y < 7) || (x < 7 && y >= n - 7);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      let on: boolean;
      if (finder(x, y)) {
        const fx = x >= n - 7 ? x - (n - 7) : x;
        const fy = y >= n - 7 ? y - (n - 7) : y;
        on = fx === 0 || fx === 6 || fy === 0 || fy === 6 || (fx >= 2 && fx <= 4 && fy >= 2 && fy <= 4);
      } else on = ((x * 7 + y * 13 + x * y) % 5) < 2;
      if (on) cells.push(<rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" />);
    }
  return (
    <div style={{ position: "absolute", inset: 30, background: "#FFFFFF", borderRadius: 10, padding: 10 }}>
      <svg viewBox={`0 0 ${n} ${n}`} width="100%" height="100%" fill="#11110F" shapeRendering="crispEdges">
        {cells}
      </svg>
    </div>
  );
}

/* ── 5 · Machines ────────────────────────────────────────────────────────── */

function MachineCard({ icon, name, state, rows, step }: { icon: ReactNode; name: string; state: ReactNode; rows: { title: string; meta: ReactNode }[]; step: number }) {
  return (
    <div className="rise" style={{ margin: "0 0 22px", ...at(step) }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "6px 20px 6px" }}>
        <span style={{ width: 24, display: "grid", placeItems: "center", color: c.strong }}>{icon}</span>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 17, fontWeight: 500, letterSpacing: -0.2 }}>{name}</div>
          <div style={{ fontSize: 13, color: c.subtle, marginTop: 1 }}>{state}</div>
        </div>
      </div>
      {rows.map((r) => (
        <Press row key={r.title} label={r.title} style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "10px 20px 10px 56px", textAlign: "left" }}>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: 15 }}>{r.title}</span>
            <span style={{ display: "block", fontSize: 13, color: c.subtle, marginTop: 2 }}>{r.meta}</span>
          </span>
          <span style={{ color: c.dim, display: "inline-flex" }}>
            <Chevron />
          </span>
        </Press>
      ))}
    </div>
  );
}

function MachinesScreen() {
  const diff = (a: number, r: number) => (
    <span style={{ fontFamily: mono, fontSize: 12 }}>
      <span style={{ color: "var(--diff-add)" }}>+{a}</span> <span style={{ color: "var(--diff-remove)" }}>−{r}</span>
    </span>
  );
  return (
    <>
      <StatusBar />
      <div style={{ display: "flex", alignItems: "center", padding: "6px 16px 10px 20px" }}>
        <div className="rise" style={{ flex: 1, ...TITLE }}>
          Machines
        </div>
        <Round label="Add a machine" style={at(1)}>
          <Plus size={17} />
        </Round>
      </div>
      <div style={{ flex: 1, overflow: "hidden" }}>
        <MachineCard
          step={2}
          icon={<ThisMacIcon size={20} />}
          name="MacBook Pro"
          state="Asleep · Kit wakes it for the next turn"
          rows={[
            { title: "KLIDE", meta: <>codex/native-session-moves · 3 files {diff(42, 8)}</> },
            { title: "notes", meta: "Clean" },
          ]}
        />
        <MachineCard
          step={3}
          icon={<MachineIcon size={20} />}
          name="klide-vps"
          state={<>Online · 1 running · <span style={{ color: c.strong }}>Night shift at 02:00</span></>}
          rows={[
            { title: "KLIDE", meta: <>night/flaky-daemon · PR #868 open {diff(19, 4)}</> },
            { title: "klide-site", meta: "Clean" },
          ]}
        />
        <div className="rise" style={{ margin: "4px 28px 0", fontSize: 13, color: c.dim, lineHeight: 1.5, ...at(4) }}>
          Code, shells and agents stay on the machine. The phone sees them over your tailnet.
        </div>
      </div>
      <TabBar active="machines" minimized={QUERY.get("scrolled") === "1"} />
      <HomeBar />
    </>
  );
}

/* ── 6 · Changes ─────────────────────────────────────────────────────────── */

const FILES = [
  { path: "src-tauri/src/agent/compaction.rs", add: 1, rm: 1 },
  { path: "src-tauri/src/agent/remote_machine.rs", add: 33, rm: 6 },
  { path: "src/components/ai/MoveToMachine.tsx", add: 8, rm: 1 },
];

function ChangesScreen() {
  const [open, setOpen] = useState(0);
  return (
    <>
      <StatusBar />
      <GlassHeader title="Changes in KLIDE" sub={<>native-session-moves · MacBook Pro</>} />
      <div style={{ flex: 1, overflow: "hidden", padding: "72px 16px 0" }}>
        <div className="rise" style={{ display: "flex", alignItems: "baseline", gap: 8, padding: "0 4px 12px" }}>
          <span style={{ fontSize: 22, fontWeight: 600, letterSpacing: -0.4 }}>3 files</span>
          <span style={{ fontFamily: mono, fontSize: 13 }}>
            <span style={{ color: "var(--diff-add)" }}>+42</span> <span style={{ color: "var(--diff-remove)" }}>−8</span>
          </span>
          <span style={{ marginLeft: "auto", fontSize: 13, color: c.subtle }}>by Kit · 12m ago</span>
        </div>
        <div style={{ background: c.fill, borderRadius: 22, padding: 4 }}>
          {FILES.map((f, i) => (
            <div key={f.path} className="rise" style={at(i + 1)}>
              <Press row label={f.path} onClick={() => setOpen(open === i ? -1 : i)} style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "11px 12px", borderRadius: 18, textAlign: "left" }}>
                <span style={{ display: "inline-flex", color: c.subtle, transform: open === i ? "none" : "rotate(-90deg)", transition: "transform var(--motion-med) var(--ease-out)" }}>
                  <ChevronIcon size={10} />
                </span>
                <span style={{ flex: 1, minWidth: 0, fontSize: 14, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", direction: "rtl", textAlign: "left" }}>{f.path}</span>
                <span style={{ fontFamily: mono, fontSize: 12 }}>
                  <span style={{ color: "var(--diff-add)" }}>+{f.add}</span> <span style={{ color: "var(--diff-remove)" }}>−{f.rm}</span>
                </span>
              </Press>
              {open === i && (
                <div className="fade" style={{ margin: "0 4px 6px", background: c.paper, borderRadius: 14, overflow: "hidden", fontFamily: mono, fontSize: 11.5, lineHeight: 1.9 }}>
                  <div style={{ padding: "0 12px", color: c.dim }}>@@ fn effective_events @@</div>
                  <div style={{ padding: "0 12px", color: c.subtle }}>&nbsp; let marker_index = find_marker(&amp;events)?;</div>
                  <div style={{ padding: "0 12px", background: "var(--diff-remove-bg)" }}>− let kept = marker_index + 1;</div>
                  <div style={{ padding: "0 12px", background: "var(--diff-add-bg)" }}>+ let kept = marker_index;</div>
                  <div style={{ padding: "0 12px", color: c.subtle }}>&nbsp; events.split_off(kept)</div>
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="rise" style={{ display: "flex", alignItems: "center", gap: 8, padding: "16px 6px 0", fontSize: 14, color: c.subtle, ...at(5) }}>
          <span style={{ color: c.accent, display: "inline-flex" }}>
            <CheckIcon size={14} />
          </span>
          cargo test passed on MacBook Pro · 2m ago
        </div>
      </div>
      {/* Ship from the phone: one primary action, the rest is a conversation. */}
      <div style={{ position: "absolute", left: 16, right: 16, bottom: 30, zIndex: 4, display: "grid", gap: 8 }}>
        <Pill style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
          <GitIcon size={16} /> Commit and open PR
        </Pill>
        <Pill quiet style={{ ...GLASS, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
          <Bolt /> Ask Kit to change something
        </Pill>
      </div>
      <HomeBar />
    </>
  );
}

/* ── page ────────────────────────────────────────────────────────────────── */

const FRAMES: { title: string; note: string; body: () => ReactNode; bg?: string }[] = [
  { title: "Meet Kit", note: "One object, one line, one action.", body: MeetKit },
  { title: "Pair", note: "The film above, one dark sheet, one pill.", body: PairIntro, bg: "#11110F" },
  { title: "Chats", note: "Tab bar, not a drawer. Running work rides above it like a mini player.", body: ChatsScreen },
  { title: "Conversation", note: "Glass header is the model / machine switch. The ask is inline.", body: ConversationScreen },
  { title: "Lock Screen", note: "A turn waiting on you is a Live Activity — answer without opening.", body: LockScreen, bg: "#0B0B0A" },
  { title: "Scan", note: "VisionKit scan, then confirm the machine by name.", body: PairScreen, bg: "#0B0B0A" },
  { title: "Machines", note: "Each machine, its checkouts and their changes. Orca-style thin client.", body: MachinesScreen },
  { title: "Changes", note: "Review the diff, ship it, or hand it back to Kit.", body: ChangesScreen },
];

function App() {
  const only = Number(QUERY.get("frame")) || 0;
  const frames = only ? [FRAMES[only - 1]] : FRAMES;
  return (
    <div style={{ minHeight: "100vh", background: "var(--bg)", padding: "48px 40px 64px", fontFamily: ui, color: c.strong }}>
      {!only && (
        <header style={{ maxWidth: 1280, margin: "0 auto 36px" }}>
          <div style={{ fontFamily: brand, fontSize: 26, fontWeight: 600, letterSpacing: -0.6 }}>Klide companion · 2026</div>
          <div style={{ fontSize: 14, color: c.subtle, marginTop: 6, maxWidth: 720, lineHeight: 1.5 }}>
            iOS 26 Liquid Glass layer, the tab-bar shape ChatGPT and Claude moved to in November, Orca Mobile's thin-client model, and Live Activities for the ask. Klide's own rules on top: no chips, no dots, type carries state.
          </div>
        </header>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 40, justifyContent: "center", maxWidth: 1360, margin: "0 auto" }}>
        {frames.map((f) => (
          <Phone key={f.title} title={f.title} note={f.note} bg={f.bg}>
            <f.body />
          </Phone>
        ))}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
