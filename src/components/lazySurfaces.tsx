// The heavy surfaces, loaded when they first render rather than at first paint.
//
// Monaco is the largest chunk in the bundle (4.5 MB) and xterm the next (0.3 MB).
// Neither is needed to paint the Welcome screen or a Focus conversation, yet a
// static import anywhere in the entry graph — main.tsx used to import the
// Monaco setup directly; App imported EditorArea and TerminalPanel; AiPanel
// imported the delegate terminal — put both on the critical path of every
// launch. These wrappers are the same `lazy()` pattern App.tsx already uses for
// its overlays, with the Suspense boundary folded in so a call site stays a
// plain `<EditorArea />`. Each Monaco consumer imports `../monaco-setup` itself,
// so the loader is pointed at the bundled editor before the first `<Editor>`
// mounts, whichever surface asks first.
//
// `scripts/check-bundle-split.mjs` fails the build if either chunk creeps back
// onto the entry's modulepreload list.
import { lazy, Suspense, useState, type ComponentProps } from "react";

const EditorAreaImpl = lazy(() => import("./EditorArea").then((m) => ({ default: m.EditorArea })));
const SpreadsheetViewerImpl = lazy(() => import("./SpreadsheetViewer").then((m) => ({ default: m.SpreadsheetViewer })));
const RemoteRunChangesImpl = lazy(() => import("./ai/RemoteRunChanges").then((m) => ({ default: m.RemoteRunChanges })));

export function RemoteRunChanges(props: ComponentProps<typeof RemoteRunChangesImpl>) {
  return <Suspense fallback={null}><RemoteRunChangesImpl {...props} /></Suspense>;
}

// "This Mac ⌄" in the AI panel's status row: only a started conversation
// shows it, so its menu and the machine probe stay off first paint.
const MoveToMachineImpl = lazy(() => import("./ai/MoveToMachine").then((m) => ({ default: m.MoveToMachine })));

export function MoveToMachine(props: ComponentProps<typeof MoveToMachineImpl>) {
  return <Suspense fallback={null}><MoveToMachineImpl {...props} /></Suspense>;
}

// The sign-in dialog hosts a Delegate terminal, so it carries xterm with it.
const DelegateLoginModalImpl = lazy(() =>
  import("./settings/DelegateLoginModal").then((m) => ({ default: m.DelegateLoginModal })),
);

// The "+" menu's Connectors row: off the first-paint path, since the menu
// opens long after launch and the row carries the connector store's wire.
const ConnectorsMenuImpl = lazy(() => import("./ai/ConnectorsMenu").then((m) => ({ default: m.ConnectorsMenu })));

export function ConnectorsMenu(props: ComponentProps<typeof ConnectorsMenuImpl>) {
  return <Suspense fallback={null}><ConnectorsMenuImpl {...props} /></Suspense>;
}

export function DelegateLoginModal(props: ComponentProps<typeof DelegateLoginModalImpl>) {
  return <Suspense fallback={null}><DelegateLoginModalImpl {...props} /></Suspense>;
}

export function SpreadsheetViewer(props: ComponentProps<typeof SpreadsheetViewerImpl>) {
  return <Suspense fallback={<div role="status" style={{ position: "fixed", right: 24, bottom: 24, zIndex: 9999 }}>Opening spreadsheet…</div>}><SpreadsheetViewerImpl {...props} /></Suspense>;
}
const TerminalPanelImpl = lazy(() => import("./TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
const DelegateTerminalSurfaceImpl = lazy(() =>
  import("./ai/DelegateTerminal").then((m) => ({ default: m.DelegateTerminalSurface })),
);
const DelegateConsoleImpl = lazy(() =>
  import("./ai/DelegateTerminal").then((m) => ({ default: m.DelegateConsole })),
);

// Type-only: erased at build time, so this does not pull EditorArea back in.
export type { EditorEmptyAction } from "./EditorArea";

/** The editor column keeps its box while the chunk loads — no layout jump. */
export function EditorArea(props: ComponentProps<typeof EditorAreaImpl>) {
  return (
    <Suspense fallback={<div style={{ flex: 1, minHeight: 0 }} />}>
      <EditorAreaImpl {...props} />
    </Suspense>
  );
}

export function TerminalPanel(props: ComponentProps<typeof TerminalPanelImpl>) {
  return (
    <Suspense fallback={null}>
      <TerminalPanelImpl {...props} />
    </Suspense>
  );
}

export function DelegateTerminalSurface(props: ComponentProps<typeof DelegateTerminalSurfaceImpl>) {
  return (
    <Suspense fallback={null}>
      <DelegateTerminalSurfaceImpl {...props} />
    </Suspense>
  );
}

export function DelegateConsole(props: ComponentProps<typeof DelegateConsoleImpl>) {
  return (
    <Suspense fallback={null}>
      <DelegateConsoleImpl {...props} />
    </Suspense>
  );
}

const DesignModeImpl = lazy(() => import("./design/DesignMode").then((m) => ({ default: m.DesignMode })));
/** Design mode — loaded the first time a conversation opens it. */
export function DesignMode(props: ComponentProps<typeof DesignModeImpl>) {
  return <Suspense fallback={null}><DesignModeImpl {...props} /></Suspense>;
}

const PrPaneImpl = lazy(() => import("./pr/PrPane").then((m) => ({ default: m.PrPane })));
/** A pull request beside a conversation — loaded the first time one is opened. */
export function PrPane(props: ComponentProps<typeof PrPaneImpl>) {
  return <Suspense fallback={null}><PrPaneImpl {...props} /></Suspense>;
}

// The command palette only mounts when opened; keep its search UI off startup.
const CommandPaletteImpl = lazy(() => import("./CommandPalette").then((m) => ({ default: m.CommandPalette })));
export function CommandPalette(props: ComponentProps<typeof CommandPaletteImpl>) {
  return <Suspense fallback={null}><CommandPaletteImpl {...props} /></Suspense>;
}

// The chat surface. `AiPanel.tsx` is the largest single module in the entry
// chunk (110 kB minified) and it carries the whole `ai/` subtree with it —
// the message renderer, the markdown renderer, the model pickers, the run
// controller, the Kit system prompt — about 290 kB that every launch
// downloaded and parsed before the Welcome screen painted, on a screen that
// has no conversation on it. Deferring it puts the shell (rail, Welcome,
// layout) on the first-paint path and fetches the panel when a surface first
// renders one. `App.tsx` renders it exactly as before, props untouched.
/** The panel itself once its code has arrived. */
let LoadedAiPanel: typeof import("./AiPanel").AiPanel | null = null;
const loadAiPanel = () =>
  import("./AiPanel").then((m) => {
    LoadedAiPanel = m.AiPanel;
    return m;
  });
const AiPanelImpl = lazy(() => loadAiPanel().then((m) => ({ default: m.AiPanel })));

/** Fetch and parse the panel once the shell has painted and gone quiet, so the
 *  first conversation opened from the Workspace strip or the rail swaps in
 *  within a frame instead of waiting on ~300 kB of code. Startup is untouched:
 *  this runs after first paint, never on its path. */
export function preloadAiPanelWhenIdle(): () => void {
  const timer = window.setTimeout(() => void loadAiPanel(), 1200);
  return () => window.clearTimeout(timer);
}

export function AiPanel(props: ComponentProps<typeof AiPanelImpl>) {
  // Code already here (preloaded): render the panel directly. Going through
  // `lazy` would still suspend once, and React holds a revealed boundary back
  // ~300 ms — the whole delay of opening the first conversation. Chosen once
  // per mount, so a panel never swaps component type (and state) under you.
  const [Direct] = useState(() => LoadedAiPanel);
  if (Direct) return <Direct {...props} />;
  return <Suspense fallback={null}><AiPanelImpl {...props} /></Suspense>;
}
