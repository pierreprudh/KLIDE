// icons — Klide's icon vocabulary, defined once.
//
// The app used to draw two rails, and each kept a private copy of every glyph —
// two Memory icons, two Orchestrators, two Mission Controls, drawn slightly
// differently and at slightly different stroke widths. Changing one changed one
// rail, which is exactly the bug that sent us looking for the dev server. (The
// rails themselves are one component now — see WorkspaceRail — but the rule
// outlives them: any surface can ask for a mark, none of them owns one.)
//
// So: one name, one drawing, one weight. A caller decides *density* (it passes
// a size); it never decides what a thing looks like.
//
// The set underneath is Phosphor, which ships weight as a variant rather than
// a tunable prop — a "light" glyph is a different set of filled outlines, not
// a thinner stroke. ICON_WEIGHT below is the single lever; changing that line
// re-weights the app.
//
// Glyphs come from `@phosphor-icons/react/dist/csr/<Name>` rather than the
// package root: the root barrel re-exports ~9,000 components, which Vite has
// to walk on every cold dev start. The per-icon path skips that and tree-shakes
// the same way in a production build.

import type { CSSProperties, ReactNode } from "react";
import type { Icon as PhosphorGlyph } from "@phosphor-icons/react";

import { ArrowCounterClockwise } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { ArrowUUpLeft } from "@phosphor-icons/react/dist/csr/ArrowUUpLeft";
import { Shuffle } from "@phosphor-icons/react/dist/csr/Shuffle";
import { Play } from "@phosphor-icons/react/dist/csr/Play";
import { Pause } from "@phosphor-icons/react/dist/csr/Pause";
import { Clock } from "@phosphor-icons/react/dist/csr/Clock";
import { Bell } from "@phosphor-icons/react/dist/csr/Bell";
import { Books } from "@phosphor-icons/react/dist/csr/Books";
import { ArrowSquareOut } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { Code } from "@phosphor-icons/react/dist/csr/Code";
import { DotsThree } from "@phosphor-icons/react/dist/csr/DotsThree";
import { PushPinSimple } from "@phosphor-icons/react/dist/csr/PushPinSimple";
import { Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { Sparkle } from "@phosphor-icons/react/dist/csr/Sparkle";
import { Check } from "@phosphor-icons/react/dist/csr/Check";
import { CheckCircle } from "@phosphor-icons/react/dist/csr/CheckCircle";
import { CornersIn } from "@phosphor-icons/react/dist/csr/CornersIn";
import { CornersOut } from "@phosphor-icons/react/dist/csr/CornersOut";
import { ArrowsOut } from "@phosphor-icons/react/dist/csr/ArrowsOut";
import { DownloadSimple } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { ArrowLeft } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { GitFork } from "@phosphor-icons/react/dist/csr/GitFork";
import { GitPullRequest } from "@phosphor-icons/react/dist/csr/GitPullRequest";
import { Key } from "@phosphor-icons/react/dist/csr/Key";
import { LockSimple } from "@phosphor-icons/react/dist/csr/LockSimple";
import { ShieldCheck } from "@phosphor-icons/react/dist/csr/ShieldCheck";
import { ArrowRight } from "@phosphor-icons/react/dist/csr/ArrowRight";
import { ArrowDown } from "@phosphor-icons/react/dist/csr/ArrowDown";
import { Browsers } from "@phosphor-icons/react/dist/csr/Browsers";
import { PencilRuler } from "@phosphor-icons/react/dist/csr/PencilRuler";
import { ArrowUp } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { StackSimple } from "@phosphor-icons/react/dist/csr/StackSimple";
import { BookmarkSimple } from "@phosphor-icons/react/dist/csr/BookmarkSimple";
import { CaretDown } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretUpDown } from "@phosphor-icons/react/dist/csr/CaretUpDown";
import { Cards } from "@phosphor-icons/react/dist/csr/Cards";
import { FileText } from "@phosphor-icons/react/dist/csr/FileText";
import { ChatTeardrop } from "@phosphor-icons/react/dist/csr/ChatTeardrop";
import { ChatTeardropDots } from "@phosphor-icons/react/dist/csr/ChatTeardropDots";
import { FileMagnifyingGlass } from "@phosphor-icons/react/dist/csr/FileMagnifyingGlass";
import { TreeStructure } from "@phosphor-icons/react/dist/csr/TreeStructure";
import { CirclesThree } from "@phosphor-icons/react/dist/csr/CirclesThree";
import { FlowArrow } from "@phosphor-icons/react/dist/csr/FlowArrow";
import { ListChecks } from "@phosphor-icons/react/dist/csr/ListChecks";
import { Folder } from "@phosphor-icons/react/dist/csr/Folder";
import { FolderOpen } from "@phosphor-icons/react/dist/csr/FolderOpen";
import { Gear } from "@phosphor-icons/react/dist/csr/Gear";
import { GitBranch } from "@phosphor-icons/react/dist/csr/GitBranch";
import { House } from "@phosphor-icons/react/dist/csr/House";
import { Info } from "@phosphor-icons/react/dist/csr/Info";
import { MagnifyingGlass } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { Plus } from "@phosphor-icons/react/dist/csr/Plus";
import { Paperclip } from "@phosphor-icons/react/dist/csr/Paperclip";
import { PuzzlePiece } from "@phosphor-icons/react/dist/csr/PuzzlePiece";
import { Rectangle } from "@phosphor-icons/react/dist/csr/Rectangle";
import { Terminal } from "@phosphor-icons/react/dist/csr/Terminal";
import { Trash } from "@phosphor-icons/react/dist/csr/Trash";
import { User } from "@phosphor-icons/react/dist/csr/User";
import { Warning } from "@phosphor-icons/react/dist/csr/Warning";
import { WarningCircle } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { X } from "@phosphor-icons/react/dist/csr/X";
import { Cursor } from "@phosphor-icons/react/dist/csr/Cursor";
import { HandPointing } from "@phosphor-icons/react/dist/csr/HandPointing";
import { Cloud } from "@phosphor-icons/react/dist/csr/Cloud";
import { Desktop } from "@phosphor-icons/react/dist/csr/Desktop";
import { Laptop } from "@phosphor-icons/react/dist/csr/Laptop";
import { DeviceMobile } from "@phosphor-icons/react/dist/csr/DeviceMobile";

/** Tailscale brand mark, from tailscale/tailscale client/web/src/assets/icons/tailscale-logo.svg. */
export function TailscaleIcon({ size = 18, ...props }: GlyphProps) {
  return <svg width={size} height={size} viewBox="0 0 21.5353 21.5353" fill="currentColor" aria-hidden="true" {...props}>
    <circle cx="2.69191" cy="10.7677" r="2.69191" />
    <circle cx="10.7676" cy="10.7677" r="2.69191" />
    <circle cx="2.69191" cy="18.8434" r="2.69191" opacity="0.2" />
    <circle cx="18.8433" cy="18.8434" r="2.69191" opacity="0.2" />
    <circle cx="10.7676" cy="18.8434" r="2.69191" />
    <circle cx="18.8433" cy="10.7677" r="2.69191" />
    <circle cx="2.69191" cy="2.69191" r="2.69191" opacity="0.2" />
    <circle cx="10.7676" cy="2.69191" r="2.69191" opacity="0.2" />
    <circle cx="18.8433" cy="2.69191" r="2.69191" opacity="0.2" />
  </svg>;
}

/** The one weight Klide draws at. Changing this line re-weights the app. */
export const ICON_WEIGHT = "light" as const;

/** Free-mode rail density. Focus's rail runs tighter and passes its own. */
export const RAIL_ICON_SIZE = 18;

export type GlyphProps = {
  size?: number;
  className?: string;
  style?: CSSProperties;
};

/** The primitive. Nothing outside this file names a weight. */
export function Icon({
  as: Glyph,
  size = RAIL_ICON_SIZE,
  ...rest
}: GlyphProps & { as: PhosphorGlyph }) {
  return <Glyph size={size} weight={ICON_WEIGHT} aria-hidden="true" {...rest} />;
}

/* ------------------------------------------------------ first project task */

// Each drawing has one accent detail against the same fine outline.
function ProjectGlyph({ size = 32, children, ...props }: GlyphProps & { children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true"
      stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" {...props}>
      {children}
    </svg>
  );
}

export function RepositoryGuideIcon(props: GlyphProps) {
  return (
    <ProjectGlyph {...props}>
      <path d="M16 8Q10 4 3 6v18q7-2 13 2Z" fill="var(--accent-soft)" stroke="none" />
      <path d="M16 8Q11 4.7 4.4 5.7A1.7 1.7 0 0 0 3 7.4v15.3A1.3 1.3 0 0 0 4.5 24Q11 23 16 26q5-3 11.5-2a1.3 1.3 0 0 0 1.5-1.3V7.4a1.7 1.7 0 0 0-1.4-1.7Q21 4.7 16 8v18" />
      <path d="M21 6.6v8l2.2-1.8 2.2 1.8V6" fill="var(--accent)" stroke="var(--accent)" strokeWidth={1.2} />
    </ProjectGlyph>
  );
}

export function RunProjectIcon(props: GlyphProps) {
  return (
    <ProjectGlyph {...props}>
      <rect x="3" y="5" width="26" height="22" rx="5" />
      <path d="M3.8 10A4.2 4.2 0 0 1 8 5.8h16a4.2 4.2 0 0 1 4.2 4.2v1H3.8Z" fill="var(--accent-soft)" stroke="none" />
      <path d="M3 11h26" />
      <path d="m9 15.5 3.5 3.5L9 22.5M16 22.5h6" stroke="var(--accent)" strokeWidth={1.8} />
    </ProjectGlyph>
  );
}

export function FirstTaskIcon(props: GlyphProps) {
  return (
    <ProjectGlyph {...props}>
      <path d="M14 28H9a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4h11a4 4 0 0 1 4 4v3" />
      <path d="M10 10h9m-9 5h5" />
      <path d="m18.7 22.1 8-8a1.8 1.8 0 0 1 2.5 0l.7.7a1.8 1.8 0 0 1 0 2.5l-8 8a3 3 0 0 1-1.4.8l-3.6 1 1-3.6a3 3 0 0 1 .8-1.4ZM25 16l3 3"
        fill="var(--accent-soft)" stroke="var(--accent)" />
    </ProjectGlyph>
  );
}

/* ---------------------------------------------------------------- machines */

/** A Remote machine — another computer a conversation can run on. */
export function MachineIcon(p: GlyphProps) {
  return <Icon as={Desktop} {...p} />;
}

/** This Mac, as a place a conversation runs. */
export function ThisMacIcon(p: GlyphProps) {
  return <Icon as={Laptop} {...p} />;
}

export function PhoneIcon(p: GlyphProps) {
  return <Icon as={DeviceMobile} {...p} />;
}

export function CloudIcon(p: GlyphProps) {
  return <Icon as={Cloud} {...p} />;
}

/* ------------------------------------------------------- rail destinations */

export function HomeIcon(p: GlyphProps) {
  return <Icon as={House} {...p} />;
}

export function SearchIcon(p: GlyphProps) {
  return <Icon as={MagnifyingGlass} {...p} />;
}

export function FolderOpenIcon(p: GlyphProps) {
  return <Icon as={FolderOpen} {...p} />;
}

export function FolderIcon(p: GlyphProps) {
  return <Icon as={Folder} {...p} />;
}

/** A compaction: the earlier turns folded into layers — the conversation
 *  summarized at this point. */
export function CompactIcon(p: GlyphProps) {
  return <Icon as={StackSimple} {...p} />;
}

/** The AI panel — a conversation with Kit, so it gets a speech mark rather
 *  than a sparkle. Two reasons beyond taste: a sparkle is the universal "AI"
 *  cliché, and Phosphor's is an outlined four-point star, which is AgentMark
 *  (filled, accent) drawn a second way for a different meaning. */
export function AiIcon(p: GlyphProps) {
  return <Icon as={ChatTeardrop} {...p} />;
}

/** The evidence a finished run left behind — the changed files, the commands
 *  it ran. A file under a lens rather than a checklist: the run already has a
 *  plan mark, and this one means "look at what came out", not "track it". */
export function ReviewIcon(p: GlyphProps) {
  return <Icon as={FileMagnifyingGlass} {...p} />;
}

/** A drawing a model made — a diagram, a page: boxes joined by lines, the
 *  shape of most of what an `svg` fence holds. */
export function DiagramIcon(p: GlyphProps) {
  return <Icon as={TreeStructure} {...p} />;
}

/** A document a run produced — a page, not a page under a magnifier: the
 *  reader is opening it to read, not to review a change to it. */
export function DocumentIcon(p: GlyphProps) {
  return <Icon as={FileText} {...p} />;
}

/** Kit asking *you* something — the run is parked on an answer. The same
 *  teardrop as AiIcon with its dots showing: one family, so the mark reads as
 *  "the conversation is speaking", not as a second, unrelated glyph. */
export function AskIcon(p: GlyphProps) {
  return <Icon as={ChatTeardropDots} {...p} />;
}

/** Git — the panel in free mode, a branch label in Focus. Same mark either
 *  way, which is the point of naming it once. */
export function GitIcon(p: GlyphProps) {
  return <Icon as={GitBranch} {...p} />;
}

export function SkillsIcon(p: GlyphProps) {
  return <Icon as={PuzzlePiece} {...p} />;
}

/** Memory — a bookmark rather than a notebook, because the AI panel's
 *  "Summarize" action (the one thing that *writes* a memory note) is already
 *  a bookmark. One mark for the writing end and the reading end. */
export function MemoryIcon(p: GlyphProps) {
  return <Icon as={BookmarkSimple} {...p} />;
}

/** The Library — Foundations and Skills behind one destination. */
export function LibraryIcon(p: GlyphProps) {
  return <Icon as={Books} {...p} />;
}

/** Mission Control — three bodies in one frame: "many runs, one board". */
export function MissionIcon(p: GlyphProps) {
  return <Icon as={CirclesThree} {...p} />;
}

/** One Mission workflow, distinct from the aggregate Mission Control board. */
export function MissionWorkflowIcon(p: GlyphProps) {
  return <Icon as={FlowArrow} {...p} />;
}

export function OrchestratorIcon(p: GlyphProps) {
  return <Icon as={FlowArrow} {...p} />;
}

export function SettingsIcon(p: GlyphProps) {
  return <Icon as={Gear} {...p} />;
}

/** Profile — the glyph plus a live status dot. The dot is drawn here rather
 *  than sourced from the set: it carries state (the local profile resolved),
 *  so it belongs to the destination, not to a glyph. */
export function ProfileIcon({ size = RAIL_ICON_SIZE, ...rest }: GlyphProps) {
  const dot = Math.max(5, Math.round(size * 0.3));
  return (
    <span style={{ position: "relative", display: "inline-flex", flexShrink: 0 }}>
      <Icon as={User} size={size} {...rest} />
      <span
        style={{
          position: "absolute",
          right: -1,
          bottom: -1,
          width: dot,
          height: dot,
          borderRadius: "50%",
          background: "var(--success)",
          outline: "1.5px solid var(--bg-elevated)",
        }}
      />
    </span>
  );
}

/* ------------------------------------------------------------ rail chrome */

/** The rail's primary action, so it gets the simplest mark in the set: a bare
 *  plus. The glyphs under it describe a place; this one only has to say
 *  "begin", and a pencil said "edit something that already exists". */
/** The agent's plan — the todo list a Goal run works through. */
export function PlanIcon(p: GlyphProps) {
  return <Icon as={ListChecks} {...p} />;
}

export function NewTaskIcon(p: GlyphProps) {
  return <Icon as={Plus} {...p} />;
}

export function CloseIcon(p: GlyphProps) {
  return <Icon as={X} {...p} />;
}

/** Removing something for good — a conversation from local history. Distinct
 *  from CloseIcon on purpose: an X on a row reads as "put this away", and the
 *  row it sits on does not come back. */
export function DeleteIcon(p: GlyphProps) {
  return <Icon as={Trash} {...p} />;
}

/** "More" — the rest of a row's actions, folded behind three dots. */
export function MoreIcon(p: GlyphProps) {
  return <Icon as={DotsThree} {...p} />;
}

/** A conversation waiting on you — an approval, a question or an edit. Klide's
 *  own: a speech bubble with the uneven round of the logo's pebbles, in the
 *  stroke of the Phosphor glyphs beside it. */
export function NeedsYouIcon({ size = 16, ...rest }: GlyphProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={ICON_WEIGHT === "light" ? 1 : 1.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...rest}>
      <path d="M8.3 2.2c3.5.1 6 2.3 5.9 5.3-.1 3.1-2.7 5.4-6.3 5.4-.8 0-1.5-.1-2.2-.3l-3 1.4.7-2.9C2.3 10.1 1.7 8.9 1.8 7.5c.1-3.1 2.9-5.4 6.5-5.3Z" />
    </svg>
  );
}

/** A switcher: the control opens a list to pick another one from. */
export function SwitcherIcon(p: GlyphProps) {
  return <Icon as={CaretUpDown} {...p} />;
}

/** A conversation the person keeps at the top of its group. */
export function PinIcon(p: GlyphProps) {
  return <Icon as={PushPinSimple} {...p} />;
}

/** Attaching a photo or a document to a turn. */
export function AttachIcon(p: GlyphProps) {
  return <Icon as={Paperclip} {...p} />;
}

export function SendIcon(p: GlyphProps) {
  return <Icon as={ArrowUp} {...p} />;
}

/** A prompt caret — the terminal reduced to the one mark that means "shell". */
export function TerminalIcon(p: GlyphProps) {
  return <Icon as={Terminal} {...p} />;
}

/** Focus's layout mark: one centered reading column. */
export function FocusLayoutIcon(p: GlyphProps) {
  return <Icon as={Rectangle} {...p} />;
}

/** Focus's Workspace style: every open project as a tab across the top. */
export function WorkspaceStyleIcon(p: GlyphProps) {
  return <Icon as={Browsers} {...p} />;
}

/** Free layout's mark: two offset panels, the mirror of FocusLayoutIcon. */
export function FreeLayoutIcon(p: GlyphProps) {
  return <Icon as={Cards} {...p} />;
}

/** The sidebar itself, as a control. The outer window remains one shape while
 *  the pane retracts and its divider becomes a short handle, so toggling reads
 *  as one object changing state rather than two unrelated icons cross-fading. */
export function SidebarIcon({
  size = RAIL_ICON_SIZE,
  className,
  style,
  collapsed = false,
}: GlyphProps & { collapsed?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      className={`klide-sidebar-icon${className ? ` ${className}` : ""}`}
      data-collapsed={collapsed || undefined}
      style={style}
      aria-hidden="true"
      focusable="false"
    >
      <rect
        className="klide-sidebar-icon-pane"
        x="3.5"
        y="4.5"
        width="4.25"
        height="11"
        rx="1.4"
        fill="currentColor"
      />
      <rect
        className="klide-sidebar-icon-frame"
        x="2.5"
        y="3.25"
        width="15"
        height="13.5"
        rx="2.75"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        className="klide-sidebar-icon-divider"
        d="M7.75 4.25V15.75"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Disclosure. `open` rotates it rather than swapping in a second glyph, so
 *  the motion reads as one control turning. */
export function ChevronIcon({ open = false, style, ...rest }: GlyphProps & { open?: boolean }) {
  return (
    <Icon
      as={CaretDown}
      style={{
        transform: open ? "rotate(180deg)" : "none",
        transition: "transform var(--motion-med) var(--ease-soft)",
        ...style,
      }}
      {...rest}
    />
  );
}

export function ExpandIcon(p: GlyphProps) { return <Icon as={ArrowsOut} {...p} />; }
export function DownloadIcon(p: GlyphProps) { return <Icon as={DownloadSimple} {...p} />; }

export function CodeIcon(p: GlyphProps) { return <Icon as={Code} {...p} />; }
export function OpenInEditorIcon(p: GlyphProps) { return <Icon as={ArrowSquareOut} {...p} />; }
export function CopyIcon(p: GlyphProps) { return <Icon as={Copy} {...p} />; }
export function VibeThinkingIcon({ size = 17, ...props }: GlyphProps) {
  return <img src="/vibe-thinking.svg" width={size} height={size} alt="" draggable={false} {...props} />;
}
/** "Save as skill" — the AI panel names a reusable pattern it noticed. */
export function SparkleIcon(p: GlyphProps) { return <Icon as={Sparkle} {...p} />; }
export function CheckIcon(p: GlyphProps) { return <Icon as={Check} {...p} />; }

/* The four notification tones — one mark each, coloured by the toast. */
export function SuccessIcon(p: GlyphProps) { return <Icon as={CheckCircle} {...p} />; }
export function InfoIcon(p: GlyphProps) { return <Icon as={Info} {...p} />; }
export function WarningIcon(p: GlyphProps) { return <Icon as={Warning} {...p} />; }
export function ErrorIcon(p: GlyphProps) { return <Icon as={WarningCircle} {...p} />; }

/** Four corners fold into an X; the same strokes remain visible throughout. */
export function VisualExpandIcon({ expanded = false, size = 18, ...props }: GlyphProps & { expanded?: boolean }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={ICON_WEIGHT === "light" ? 1.25 : 1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-expanded={expanded} {...props}>
    {[0, 90, 180, 270].map(angle => <g key={angle} transform={`rotate(${angle} 12 12)`}>
      <g className="visual-expand-corner">
        <path className="visual-expand-arm-v" d="M5 5V10" />
        <path className="visual-expand-arm-h" d="M5 5H10" />
      </g>
    </g>)}
  </svg>;
}

/** Refresh, or play again from the start. */
export function ReplayIcon(p: GlyphProps) { return <Icon as={ArrowCounterClockwise} {...p} />; }
/** A new random arrangement — a project mark's pixels reshuffled. */
export function ShuffleIcon(p: GlyphProps) { return <Icon as={Shuffle} {...p} />; }

/** Take back what was done — a run's file changes. */
export function UndoIcon(p: GlyphProps) { return <Icon as={ArrowUUpLeft} {...p} />; }

/** Design mode's three tools: change an element, comment on it, use the page. */
/** The running app, beside the conversation. */
/** The sidebar icon's own frame with a bar across the top, so the two read as a pair. */
export function PreviewIcon({ size = RAIL_ICON_SIZE, className, style }: GlyphProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.3" className={className} style={style} aria-hidden="true" focusable="false">
      <rect x="2.5" y="3.25" width="15" height="13.5" rx="2.75" />
      <path d="M2.5 7.5H17.5" />
    </svg>
  );
}
/** A pane that takes its neighbour's place, and gives it back. */
export function PaneExpandIcon({ expanded = false, ...p }: GlyphProps & { expanded?: boolean }) { return <Icon as={expanded ? CornersIn : CornersOut} {...p} />; }
/** Design mode: change the running app by pointing at it. */
export function DesignIcon(p: GlyphProps) { return <Icon as={PencilRuler} {...p} />; }
export function SelectToolIcon(p: GlyphProps) { return <Icon as={Cursor} {...p} />; }
export function CommentToolIcon(p: GlyphProps) { return <Icon as={ChatTeardrop} {...p} />; }
export function UseToolIcon(p: GlyphProps) { return <Icon as={HandPointing} {...p} />; }

/** Trace playback and recorded waiting time. */
export function PlayIcon(p: GlyphProps) { return <Icon as={Play} {...p} />; }
export function PauseIcon(p: GlyphProps) { return <Icon as={Pause} {...p} />; }
export function ClockIcon(p: GlyphProps) { return <Icon as={Clock} {...p} />; }
/** A notification on this Mac. */
export function BellIcon(p: GlyphProps) { return <Icon as={Bell} {...p} />; }

/** A full arrow for directional actions. Dropdowns use ChevronIcon. */
export function ArrowDownIcon(p: GlyphProps) { return <Icon as={ArrowDown} {...p} />; }

export function ArrowLeftIcon(p: GlyphProps) { return <Icon as={ArrowLeft} {...p} />; }
export function GitForkIcon(p: GlyphProps) { return <Icon as={GitFork} {...p} />; }
/** A pull request, beside the conversation or in its corner. */
export function PullRequestIcon(p: GlyphProps) { return <Icon as={GitPullRequest} {...p} />; }
export function KeyIcon(p: GlyphProps) { return <Icon as={Key} {...p} />; }
export function LockIcon(p: GlyphProps) { return <Icon as={LockSimple} {...p} />; }
export function ShieldCheckIcon(p: GlyphProps) { return <Icon as={ShieldCheck} {...p} />; }
export function UserIcon(p: GlyphProps) { return <Icon as={User} {...p} />; }
export function ArrowRightIcon(p: GlyphProps) { return <Icon as={ArrowRight} {...p} />; }
