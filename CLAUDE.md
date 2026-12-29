# CLAUDE.md — Klide

Klide is one workspace for your coding agents: a familiar IDE layout, a calm minimal look, and every agent side by side, including Kit, the Klide agent. Tauri 2 (Rust) + React 19/TypeScript + Monaco + xterm.js.

Pierre is new to desktop apps and learning Rust. Explain for a smart beginner, cite docs, prefer fewer moving parts.

## Read on demand

Load only what the task touches:

| Working on | Read |
|---|---|
| Where a file lives, how a subsystem works | `docs/ARCHITECTURE.md` (repo layout + one section per subsystem) |
| UI, colours, spacing, themes | `Design.md` + `src/styles/tokens.css` |
| Logo, names, wording, artwork | `BRAND_GUIDELINES.md` |
| Names in reviews and docs | `CONTEXT.md` (domain vocabulary) |
| Harness trust, modes, permissions | `docs/HARNESS_CONTRACT.md` |
| Run coordination | `docs/AGENT_COORDINATION.md` |
| Missions | `docs/MISSION_ORCHESTRATION.md` |
| Auto routing | `docs/MODEL_ROUTING.md` |
| What shipped when | `CHANGELOG.md`, `TODO.md` |

## Design rules

- "Minimalist" is visual, not feature pruning: keep the IDE structure (rail, tabs, editor, status bar, panel).
- Light themes: `#F5F6F7` for chrome, rails, sidebars; `#FFFFFF` for content, editor, terminal, panels. No warm off-whites. Use the tokens in `src/styles/tokens.css`; keep Monaco, terminal and swatches in sync.
- Rounded groups (12px), rounded controls (8px), fine dividers (`--hairline`), generous spacing. No gradients, heavy shadows, saturated accents, chips or status dots.
- Subtle chevrons for dropdowns, full arrows for navigation. Fades, no bounces. Icons only when they earn their place, from `src/icons.tsx`.
- The arrow cursor everywhere, never the hand (`cursor: pointer`): clickable things show it by look and hover, like a native Mac app.
- If a UI element doesn't serve clarity, it doesn't ship.

## Development

```bash
npm install
npm run tauri dev      # Vite + Rust hot reload
```

`npx tsc --noEmit` and `cargo check` (in `src-tauri/`) must pass before committing. Don't run `cargo fmt` (the crate isn't fmt-clean).

To wait for a pull request, run `node scripts/pr-wait.mjs <number>` in the background (`--merge` merges it once green) instead of writing a polling loop.

## Working conventions

- **Two halves.** TypeScript/React in `src/`, Rust in `src-tauri/`; they talk via `invoke()`, `Channel<T>` and `emit`/`listen`. Covered command families go through typed wrappers in `src/ipc/`.
- **One agent loop, in Rust** (`src-tauri/src/agent/mod.rs`). AiPanel only starts runs and renders events; never add a frontend tool loop.
- **Tools are defined once in Rust** (`ToolEntry` in `agent/tools.rs`); the frontend fetches schemas over IPC.
- **Provider facts live on one row** in `providers.rs`; regenerate the TS mirror with `KLIDE_WRITE_MIRROR=1 cargo test provider_catalog_mirror_is_current`.
- **Prompt caching:** each request must open with the previous request's exact bytes. Keep the system prompt frozen; per-turn context goes in the conversation.
- **No API keys in the frontend.** Keys live in the macOS Keychain.
- **Workspace-rooted file access.** Agent tools check paths stay inside the workspace.
- **Durable state goes through `durable.rs`**, blocking IO through `blocking.rs` (`async fn` + `blocking::run`).
- **GitHub identity is pinned** via `~/.klide/github_account.json` per command; never change gh's global account.
- **Styling:** inline styles + CSS custom properties; no CSS framework before v1.0.
- New tracked docs need a `!docs/NAME.md` line in `.gitignore`.
