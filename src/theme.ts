export type ThemeId =
  | "klide-light"
  | "sage-garden"
  | "sage-garden-dark"
  | "cursor-dark"
  | "vscode-dark"
  | "github-light"
  | "cerulean"
  | "cerulean-dark"
  | "solarized-dark";

export type ThemeMeta = {
  id: ThemeId;
  name: string;
  description: string;
  isDark: boolean;
  swatches: string[];
};

/** Klide's main theme: what a first run on a light Mac opens in. */
export const MAIN_THEME: ThemeId = "cerulean";
/** Its dark side: what a first run on a dark Mac opens in. */
export const MAIN_DARK_THEME: ThemeId = "cerulean-dark";

export const THEMES: ThemeMeta[] = [
  {
    id: "cerulean",
    name: "Cerulean",
    description: "Klide’s own: white canvas, grey sidebar, water blue only where something is highlighted.",
    isDark: false,
    swatches: ["#F5F6F7", "#FFFFFF", "#2596BE", "#1C1B18"],
  },
  {
    id: "cerulean-dark",
    name: "Cerulean Dark",
    description: "Cerulean at night: a black page beside grey chrome, water blue only where something is highlighted.",
    isDark: true,
    swatches: ["#1B1B1A", "#11110F", "#4FB4D8", "#DDDBD4"],
  },
  {
    id: "klide-light",
    name: "Klide Light",
    description: "Light grey chrome, white content, and a quiet sage accent.",
    isDark: false,
    swatches: ["#F5F6F7", "#FFFFFF", "#5A7B4C", "#1c1c1c"],
  },
  {
    id: "sage-garden",
    name: "Sage Garden",
    description: "Klide Light with cool ink and a greyer sage — one shade crisper.",
    isDark: false,
    swatches: ["#F5F6F7", "#FFFFFF", "#7C9082", "#1A1F2E"],
  },
  {
    id: "sage-garden-dark",
    name: "Sage Garden Dark",
    description: "Warm near-black under cool light, with the accent back on sage.",
    isDark: true,
    swatches: ["#191C18", "#131512", "#8FAA97", "#C3C8C4"],
  },
  {
    id: "cursor-dark",
    name: "Midnight",
    description: "A black page beside grey chrome, with a blue-violet assistant accent.",
    isDark: true,
    swatches: ["#171715", "#11110F", "#8EA2FF", "#C8C6BE"],
  },
  {
    id: "vscode-dark",
    name: "VS Code Dark",
    description: "Classic editor contrast with familiar blue selection.",
    isDark: true,
    swatches: ["#252526", "#1E1E1E", "#007ACC", "#CCCCCC"],
  },
  {
    id: "github-light",
    name: "GitHub Light",
    description: "Clean white workspace with crisp blue UI states.",
    isDark: false,
    swatches: ["#F5F6F7", "#FFFFFF", "#0969DA", "#24292F"],
  },
  {
    id: "solarized-dark",
    name: "Solarized Dark",
    description: "Muted blue-green terminal energy for long sessions.",
    isDark: true,
    swatches: ["#073642", "#002B36", "#B58900", "#93A1A1"],
  },
];

export function getThemeMeta(id: ThemeId): ThemeMeta {
  return THEMES.find((theme) => theme.id === id) ?? THEMES[0];
}

// The 16 ANSI colors xterm.js uses to render program output (ls, git, prompts,
// etc.) plus the text-selection highlight. background/foreground/cursor stay in
// tokens.css so the panel chrome and the terminal surface never drift; this map
// only covers the ANSI palette, which nothing else in the app needs.
export type TerminalAnsi = {
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
};

const TERMINAL_ANSI: Record<ThemeId, TerminalAnsi> = {
  // Muted ANSI colours keep program output readable on the white terminal.
  // Chrome and backgrounds come from tokens.css; semantic colours stay distinct.
  "klide-light": {
    selectionBackground: "#E4E7EB",
    black: "#403E3A",
    red: "#A8514A",
    green: "#6A7B45",
    yellow: "#9A7A33",
    blue: "#4E6CA8",
    magenta: "#8A5F9E",
    cyan: "#3F8389",
    white: "#6E6C66",
    brightBlack: "#94918A",
    brightRed: "#BC6258",
    brightGreen: "#7E9158",
    brightYellow: "#AE8B41",
    brightBlue: "#6280BC",
    brightMagenta: "#9C75AE",
    brightCyan: "#52969C",
    brightWhite: "#3A3833",
  },
  // Klide Light's earthy set, rotated cool to sit on Sage Garden's blue-charcoal
  // ink — same muted energy, none of the sepia.
  "sage-garden": {
    selectionBackground: "#DCDFD8",
    black: "#3A3F4B",
    red: "#A85B52",
    green: "#6E8A76",
    yellow: "#98802F",
    blue: "#4E6CA8",
    magenta: "#84639C",
    cyan: "#3F8389",
    white: "#6B7180",
    brightBlack: "#8F95A1",
    brightRed: "#BC6E63",
    brightGreen: "#82A089",
    brightYellow: "#AC9243",
    brightBlue: "#6280BC",
    brightMagenta: "#9779AC",
    brightCyan: "#52969C",
    brightWhite: "#2C313E",
  },
  // Midnight's set with the blue-violet pulled back to sage, so program output
  // agrees with the chrome instead of importing Cursor's accent.
  "sage-garden-dark": {
    selectionBackground: "#2E3A31",
    black: "#282B26",
    red: "#D98C84",
    green: "#8FAA97",
    yellow: "#D0A85C",
    blue: "#8AA3B8",
    magenta: "#B295BE",
    cyan: "#84B5B0",
    white: "#C3C8C4",
    brightBlack: "#5F6560",
    brightRed: "#E9A199",
    brightGreen: "#A6C2AD",
    brightYellow: "#E0BE79",
    brightBlue: "#A3BACD",
    brightMagenta: "#C6ADD1",
    brightCyan: "#9DCAC5",
    brightWhite: "#EDEFEC",
  },
  "cursor-dark": {
    selectionBackground: "#303A64",
    black: "#2A2824",
    red: "#E67C73",
    green: "#8EC07C",
    yellow: "#DFA56B",
    blue: "#8EA2FF",
    magenta: "#C6A0F6",
    cyan: "#88C0D0",
    white: "#C8C6BE",
    brightBlack: "#65635D",
    brightRed: "#F09487",
    brightGreen: "#A3D295",
    brightYellow: "#EAB987",
    brightBlue: "#A6B6FF",
    brightMagenta: "#D4B8F9",
    brightCyan: "#9FD0DE",
    brightWhite: "#ECEAE1",
  },
  "vscode-dark": {
    selectionBackground: "#264F78",
    black: "#2A2A2A",
    red: "#CD3131",
    green: "#0DBC79",
    yellow: "#E5E510",
    blue: "#2472C8",
    magenta: "#BC3FBC",
    cyan: "#11A8CD",
    white: "#E5E5E5",
    brightBlack: "#666666",
    brightRed: "#F14C4C",
    brightGreen: "#23D18B",
    brightYellow: "#F5F543",
    brightBlue: "#3B8EEA",
    brightMagenta: "#D670D6",
    brightCyan: "#29B8DB",
    brightWhite: "#F5F5F5",
  },
  "github-light": {
    selectionBackground: "#B6E3FF",
    black: "#24292E",
    red: "#D73A49",
    green: "#1A7F37",
    yellow: "#9A6700",
    blue: "#0969DA",
    magenta: "#8250DF",
    cyan: "#0598BC",
    white: "#6A737D",
    brightBlack: "#959DA5",
    brightRed: "#CB2431",
    brightGreen: "#22863A",
    brightYellow: "#B08800",
    brightBlue: "#005CC5",
    brightMagenta: "#5A32A3",
    brightCyan: "#3192AA",
    brightWhite: "#24292F",
  },
  // Neutral ink with the accent as the ANSI blue; the other hues are
  // muted so program output doesn't compete with the one blue in the chrome.
  cerulean: {
    selectionBackground: "#CDE6F1",
    black: "#2D2C28",
    red: "#B5524B",
    green: "#3E8A5F",
    yellow: "#A57A22",
    blue: "#1E80A3",
    magenta: "#8A5FA8",
    cyan: "#2A8F92",
    white: "#716F68",
    brightBlack: "#9C9A92",
    brightRed: "#C8665E",
    brightGreen: "#52A074",
    brightYellow: "#B98D35",
    brightBlue: "#2596BE",
    brightMagenta: "#9E74BB",
    brightCyan: "#3AA5A8",
    brightWhite: "#1C1B18",
  },
  // Midnight's set with water blue as the ANSI blue, and a greener cyan beside it.
  "cerulean-dark": {
    selectionBackground: "#1F4351",
    black: "#2A2824",
    red: "#E67C73",
    green: "#8EC07C",
    yellow: "#DFA56B",
    blue: "#4FB4D8",
    magenta: "#C6A0F6",
    cyan: "#7CC4BC",
    white: "#C8C6BE",
    brightBlack: "#65635D",
    brightRed: "#F09487",
    brightGreen: "#A3D295",
    brightYellow: "#EAB987",
    brightBlue: "#7FCBE6",
    brightMagenta: "#D4B8F9",
    brightCyan: "#98D6CF",
    brightWhite: "#ECEAE1",
  },
  // Canonical Solarized palette.
  "solarized-dark": {
    selectionBackground: "#164B55",
    black: "#073642",
    red: "#DC322F",
    green: "#859900",
    yellow: "#B58900",
    blue: "#268BD2",
    magenta: "#D33682",
    cyan: "#2AA198",
    white: "#EEE8D5",
    brightBlack: "#002B36",
    brightRed: "#CB4B16",
    brightGreen: "#586E75",
    brightYellow: "#657B83",
    brightBlue: "#839496",
    brightMagenta: "#6C71C4",
    brightCyan: "#93A1A1",
    brightWhite: "#FDF6E3",
  },
};

export function getTerminalAnsi(id: ThemeId): TerminalAnsi {
  return TERMINAL_ANSI[id] ?? TERMINAL_ANSI["klide-light"];
}

export function normalizeThemeId(value: string | null): ThemeId {
  if (value === "light") return "klide-light";
  if (value === "dark") return "cursor-dark";
  return THEMES.some((theme) => theme.id === value)
    ? (value as ThemeId)
    : MAIN_THEME;
}

export function getNextThemeId(id: ThemeId): ThemeId {
  const index = THEMES.findIndex((theme) => theme.id === id);
  return THEMES[(index + 1) % THEMES.length].id;
}

export const MONACO_THEME_IDS: Record<ThemeId, string> = {
  "klide-light": "klide-monaco-light",
  "sage-garden": "klide-monaco-sage-garden",
  "sage-garden-dark": "klide-monaco-sage-garden-dark",
  "cursor-dark": "klide-monaco-midnight",
  "vscode-dark": "klide-monaco-vscode-dark",
  "github-light": "klide-monaco-github-light",
  cerulean: "klide-monaco-cerulean",
  "cerulean-dark": "klide-monaco-cerulean-dark",
  "solarized-dark": "klide-monaco-solarized-dark",
};

type DiagnosticsDefaultsLike = {
  setDiagnosticsOptions: (options: {
    noSemanticValidation?: boolean;
    noSyntaxValidation?: boolean;
  }) => void;
};

type MonacoLike = {
  editor: {
    defineTheme: (themeName: string, themeData: any) => void;
  };
  // Top level since Monaco 0.55; `languages.typescript` is an empty stub now.
  typescript?: {
    typescriptDefaults?: DiagnosticsDefaultsLike;
    javascriptDefaults?: DiagnosticsDefaultsLike;
  };
};

/** Standalone Monaco runs its TS worker with no project context — it can't
 *  see node_modules or tsconfig.json, so semantic validation flags every
 *  import with "Cannot find module" (the red underlines). The project's own
 *  language server reports those (`src/lsp/`); the worker keeps to syntax,
 *  and `src/lsp/editor.ts` silences that too while a server runs. */
export function configureMonacoDiagnostics(monaco: MonacoLike) {
  const ts = monaco.typescript;
  for (const defaults of [ts?.typescriptDefaults, ts?.javascriptDefaults]) {
    defaults?.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
  }
}

/** The one `beforeMount` every Monaco surface should use: themes + language
 *  diagnostics config. */
export function prepareMonaco(monaco: MonacoLike) {
  defineKlideMonacoThemes(monaco);
  configureMonacoDiagnostics(monaco);
}

let monacoThemesDefined = false;

/** The tokens Monaco draws itself and so cannot read from CSS: `--danger`,
 *  `--warning` and `--accent` of each theme. `theme.test.ts` holds them to
 *  `tokens.css`. */
export const EDITOR_SIGNALS: Record<ThemeId, { danger: string; warning: string; accent: string }> = {
  "klide-light": { danger: "#A8514A", warning: "#916925", accent: "#5A7B4C" },
  "sage-garden": { danger: "#A85B52", warning: "#8A6C27", accent: "#7C9082" },
  "sage-garden-dark": { danger: "#D98C84", warning: "#D0A85C", accent: "#8FAA97" },
  "cursor-dark": { danger: "#CA6159", warning: "#B5832E", accent: "#8EA2FF" },
  "vscode-dark": { danger: "#DE746C", warning: "#B5832E", accent: "#007ACC" },
  "github-light": { danger: "#A8514A", warning: "#916925", accent: "#0969DA" },
  cerulean: { danger: "#B5524B", warning: "#80591A", accent: "#2596BE" },
  "cerulean-dark": { danger: "#D06A62", warning: "#C08E38", accent: "#4FB4D8" },
  "solarized-dark": { danger: "#F4756B", warning: "#C79033", accent: "#B58900" },
};

/** Underlines, lists and the references view in the theme's own colours.
 *  Design.md: selection is a grey lift, the text colour at 10% (hover 5%),
 *  never the accent. The sheets themselves are styled in `tokens.css`. */
function codeColors(colors: Record<string, string>, signal: (typeof EDITOR_SIGNALS)[ThemeId]): Record<string, string> {
  const paper = colors["editor.background"];
  const ink = colors["editor.foreground"];
  const line = colors["editorIndentGuide.background1"];
  const quiet = colors["editorLineNumber.foreground"];
  const selected = `${ink}1A`;
  const hovered = `${ink}0D`;
  return {
    focusBorder: "#00000000",
    "editorError.foreground": signal.danger,
    "editorWarning.foreground": signal.warning,
    "editorInfo.foreground": quiet,
    "editorHint.foreground": quiet,
    "editorOverviewRuler.errorForeground": signal.danger,
    "editorOverviewRuler.warningForeground": signal.warning,
    "editorOverviewRuler.infoForeground": line,
    "editorMarkerNavigation.background": paper,
    "editorMarkerNavigationError.background": line,
    "editorMarkerNavigationWarning.background": line,
    "editorMarkerNavigationInfo.background": line,
    // Brackets are punctuation; a colour per depth says little, loudly.
    ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((depth) => [`editorBracketHighlight.foreground${depth}`, ink])),
    "editorBracketHighlight.unexpectedBracket.foreground": signal.danger,
    "editorBracketMatch.background": selected,
    "editorBracketMatch.border": "#00000000",
    "editor.wordHighlightBackground": selected,
    "editor.wordHighlightStrongBackground": selected,
    "editor.wordHighlightTextBackground": selected,
    "editorLink.activeForeground": signal.accent,
    "textLink.foreground": signal.accent,
    "progressBar.background": quiet,
    "editorWidget.background": paper,
    "editorWidget.border": line,
    "editorHoverWidget.background": paper,
    "editorHoverWidget.border": line,
    "editorHoverWidget.highlightForeground": ink,
    "editorSuggestWidget.background": paper,
    "editorSuggestWidget.border": line,
    "editorSuggestWidget.foreground": ink,
    "editorSuggestWidget.selectedBackground": selected,
    "editorSuggestWidget.selectedForeground": ink,
    "editorSuggestWidget.selectedIconForeground": ink,
    "editorSuggestWidget.highlightForeground": ink,
    "editorSuggestWidget.focusHighlightForeground": ink,
    "list.hoverBackground": hovered,
    "list.focusBackground": selected,
    "list.focusForeground": ink,
    "list.activeSelectionBackground": selected,
    "list.activeSelectionForeground": ink,
    "list.inactiveSelectionBackground": selected,
    "badge.background": "#00000000",
    "badge.foreground": quiet,
    "peekView.border": line,
    "peekViewTitle.background": paper,
    "peekViewTitleLabel.foreground": ink,
    "peekViewTitleDescription.foreground": quiet,
    "peekViewEditor.background": paper,
    "peekViewEditorGutter.background": paper,
    "peekViewEditor.matchHighlightBackground": selected,
    "peekViewResult.background": paper,
    "peekViewResult.fileForeground": ink,
    "peekViewResult.lineForeground": ink,
    "peekViewResult.matchHighlightBackground": "#00000000",
    "peekViewResult.selectionBackground": selected,
    "peekViewResult.selectionForeground": ink,
  };
}

export function getMonacoThemeId(id: ThemeId): string {
  return MONACO_THEME_IDS[id];
}

export function defineKlideMonacoThemes(monaco: MonacoLike) {
  if (monacoThemesDefined) return;

  const sharedRules = [
    { token: "comment", foreground: "7A7A76", fontStyle: "italic" },
    { token: "keyword", foreground: "4263EB" },
    { token: "string", foreground: "0F7B6C" },
    { token: "number", foreground: "B56300" },
    { token: "type", foreground: "7C5CDA" },
    { token: "function", foreground: "0969DA" },
    { token: "variable", foreground: "2B2C2E" },
  ];

  const themes: Record<ThemeId, any> = {
    "klide-light": {
      base: "vs",
      inherit: true,
      rules: sharedRules,
      colors: {
        "editor.background": "#FFFFFF",
        "editor.foreground": "#2B2C2E",
        "editorLineNumber.foreground": "#A1A19B",
        "editorLineNumber.activeForeground": "#2B2C2E",
        "editorCursor.foreground": "#5A7B4C",
        "editor.selectionBackground": "#D4D9CA",
        "editor.inactiveSelectionBackground": "#E9ECEF",
        "editor.lineHighlightBackground": "#F5F6F7",
        "editorGutter.background": "#FFFFFF",
        "editorIndentGuide.background1": "#E4E7EB",
        "editorIndentGuide.activeBackground1": "#CDD2D8",
      },
    },
    "sage-garden": {
      base: "vs",
      inherit: true,
      rules: [
        { token: "comment", foreground: "7B8290", fontStyle: "italic" },
        { token: "keyword", foreground: "4263EB" },
        { token: "string", foreground: "0F7B6C" },
        { token: "number", foreground: "B56300" },
        { token: "type", foreground: "7C5CDA" },
        { token: "function", foreground: "0969DA" },
        { token: "variable", foreground: "3A3F4B" },
      ],
      colors: {
        "editor.background": "#FFFFFF",
        "editor.foreground": "#3A3F4B",
        "editorLineNumber.foreground": "#A3A8B2",
        "editorLineNumber.activeForeground": "#3A3F4B",
        "editorCursor.foreground": "#7C9082",
        "editor.selectionBackground": "#D2DAD3",
        "editor.inactiveSelectionBackground": "#E3E7E2",
        "editor.lineHighlightBackground": "#F5F6F7",
        "editorGutter.background": "#FFFFFF",
        "editorIndentGuide.background1": "#E4E7EB",
        "editorIndentGuide.activeBackground1": "#D5D8D6",
      },
    },
    "sage-garden-dark": {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "6E756F", fontStyle: "italic" },
        { token: "keyword", foreground: "A3BACD" },
        { token: "string", foreground: "8FAA97" },
        { token: "number", foreground: "D0A85C" },
        { token: "type", foreground: "C6ADD1" },
        { token: "function", foreground: "9DCAC5" },
        { token: "variable", foreground: "C3C8C4" },
      ],
      colors: {
        "editor.background": "#131512",
        "editor.foreground": "#C3C8C4",
        "editorLineNumber.foreground": "#5F6560",
        "editorLineNumber.activeForeground": "#C3C8C4",
        "editorCursor.foreground": "#8FAA97",
        "editor.selectionBackground": "#2E3A31",
        "editor.inactiveSelectionBackground": "#232A25",
        "editor.lineHighlightBackground": "#191C18",
        "editorGutter.background": "#131512",
        "editorIndentGuide.background1": "#262A24",
        "editorIndentGuide.activeBackground1": "#353A33",
      },
    },
    "cursor-dark": {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "65635D", fontStyle: "italic" },
        { token: "keyword", foreground: "8EA2FF" },
        { token: "string", foreground: "8EC07C" },
        { token: "number", foreground: "DFA56B" },
        { token: "type", foreground: "C6A0F6" },
        { token: "function", foreground: "A6C8FF" },
        { token: "variable", foreground: "C8C6BE" },
      ],
      colors: {
        "editor.background": "#11110F",
        "editor.foreground": "#C8C6BE",
        "editorLineNumber.foreground": "#65635D",
        "editorLineNumber.activeForeground": "#C8C6BE",
        "editorCursor.foreground": "#8EA2FF",
        "editor.selectionBackground": "#303A64",
        "editor.inactiveSelectionBackground": "#242B45",
        "editor.lineHighlightBackground": "#171715",
        "editorGutter.background": "#11110F",
        "editorIndentGuide.background1": "#292824",
        "editorIndentGuide.activeBackground1": "#36342F",
      },
    },
    "vscode-dark": {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "6A9955", fontStyle: "italic" },
        { token: "keyword", foreground: "569CD6" },
        { token: "string", foreground: "CE9178" },
        { token: "number", foreground: "B5CEA8" },
        { token: "type", foreground: "4EC9B0" },
        { token: "function", foreground: "DCDCAA" },
        { token: "variable", foreground: "9CDCFE" },
      ],
      colors: {
        "editor.background": "#1E1E1E",
        "editor.foreground": "#CCCCCC",
        "editorLineNumber.foreground": "#858585",
        "editorLineNumber.activeForeground": "#C6C6C6",
        "editorCursor.foreground": "#AEAFAD",
        "editor.selectionBackground": "#264F78",
        "editor.inactiveSelectionBackground": "#3A3D41",
        "editor.lineHighlightBackground": "#2A2D2E",
        "editorGutter.background": "#1E1E1E",
        "editorIndentGuide.background1": "#404040",
        "editorIndentGuide.activeBackground1": "#707070",
      },
    },
    "github-light": {
      base: "vs",
      inherit: true,
      rules: [
        { token: "comment", foreground: "6A737D", fontStyle: "italic" },
        { token: "keyword", foreground: "D73A49" },
        { token: "string", foreground: "032F62" },
        { token: "number", foreground: "005CC5" },
        { token: "type", foreground: "6F42C1" },
        { token: "function", foreground: "6F42C1" },
        { token: "variable", foreground: "24292F" },
      ],
      colors: {
        "editor.background": "#FFFFFF",
        "editor.foreground": "#24292F",
        "editorLineNumber.foreground": "#8C959F",
        "editorLineNumber.activeForeground": "#24292F",
        "editorCursor.foreground": "#0969DA",
        "editor.selectionBackground": "#B6E3FF",
        "editor.inactiveSelectionBackground": "#DDF4FF",
        "editor.lineHighlightBackground": "#F6F8FA",
        "editorGutter.background": "#FFFFFF",
        "editorIndentGuide.background1": "#D8DEE4",
        "editorIndentGuide.activeBackground1": "#C9D1D9",
      },
    },
    cerulean: {
      base: "vs",
      inherit: true,
      rules: [
        { token: "comment", foreground: "8A8A92", fontStyle: "italic" },
        { token: "keyword", foreground: "1E80A3" },
        { token: "string", foreground: "2F8060" },
        { token: "number", foreground: "B06A1E" },
        { token: "type", foreground: "7358C4" },
        { token: "function", foreground: "17698A" },
        { token: "variable", foreground: "2A2A2F" },
      ],
      colors: {
        "editor.background": "#FFFFFF",
        "editor.foreground": "#2D2C28",
        "editorLineNumber.foreground": "#AAA8A1",
        "editorLineNumber.activeForeground": "#2D2C28",
        "editorCursor.foreground": "#2596BE",
        "editor.selectionBackground": "#CDE6F1",
        "editor.inactiveSelectionBackground": "#E3F0F6",
        "editor.lineHighlightBackground": "#F5F6F7",
        "editorGutter.background": "#FFFFFF",
        "editorIndentGuide.background1": "#E4E7EB",
        "editorIndentGuide.activeBackground1": "#CDD2D8",
      },
    },
    "cerulean-dark": {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "65635D", fontStyle: "italic" },
        { token: "keyword", foreground: "4FB4D8" },
        { token: "string", foreground: "8EC07C" },
        { token: "number", foreground: "DFA56B" },
        { token: "type", foreground: "C6A0F6" },
        { token: "function", foreground: "93D3EA" },
        { token: "variable", foreground: "C8C6BE" },
      ],
      colors: {
        "editor.background": "#11110F",
        "editor.foreground": "#C8C6BE",
        "editorLineNumber.foreground": "#65635D",
        "editorLineNumber.activeForeground": "#C8C6BE",
        "editorCursor.foreground": "#4FB4D8",
        "editor.selectionBackground": "#1F4351",
        "editor.inactiveSelectionBackground": "#1A2F38",
        "editor.lineHighlightBackground": "#171715",
        "editorGutter.background": "#11110F",
        "editorIndentGuide.background1": "#292824",
        "editorIndentGuide.activeBackground1": "#36342F",
      },
    },
    "solarized-dark": {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "657B83", fontStyle: "italic" },
        { token: "keyword", foreground: "859900" },
        { token: "string", foreground: "2AA198" },
        { token: "number", foreground: "D33682" },
        { token: "type", foreground: "B58900" },
        { token: "function", foreground: "268BD2" },
        { token: "variable", foreground: "EEE8D5" },
      ],
      colors: {
        "editor.background": "#002B36",
        "editor.foreground": "#EEE8D5",
        "editorLineNumber.foreground": "#657B83",
        "editorLineNumber.activeForeground": "#93A1A1",
        "editorCursor.foreground": "#B58900",
        "editor.selectionBackground": "#164B55",
        "editor.inactiveSelectionBackground": "#073642",
        "editor.lineHighlightBackground": "#073642",
        "editorGutter.background": "#002B36",
        "editorIndentGuide.background1": "#174652",
        "editorIndentGuide.activeBackground1": "#315D66",
      },
    },
  };

  for (const theme of THEMES) {
    const definition = themes[theme.id];
    definition.colors = { ...codeColors(definition.colors, EDITOR_SIGNALS[theme.id]), ...definition.colors };
    monaco.editor.defineTheme(MONACO_THEME_IDS[theme.id], definition);
  }
  monacoThemesDefined = true;
}
