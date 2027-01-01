# Klide architecture

The full map of the code: stack, repo layout, how the pieces fit, what has shipped. `CLAUDE.md` keeps only the rules every session needs and points here; read the section for the area you are changing.

## Stack

| Layer | Tech | Notes |
|---|---|---|
| Shell | **Tauri 2** | Rust backend, native webview, 27 MB app bundle (measured 2026-08-24; re-measure with `du -sh src-tauri/target/release/bundle/macos/Klide.app`) |
| Editor | **Monaco** via `@monaco-editor/react` | The browser editor core (also used by VS Code) |
| Terminal | **xterm.js** + Rust **portable-pty** | Real shell, not a sandbox |
| Frontend | **React 19 + TypeScript + Vite** | |
| Local AI | **Ollama** (`localhost:11434`) + **MLX** (`mlx_lm.server` on `:8080`) | Both run the full tool harness; Ollama lists installed models |
| Online AI | Anthropic, OpenAI, Mistral, xAI, DeepSeek, OpenRouter, Gemini, Vertex AI, Bedrock, Azure OpenAI, Groq, Cerebras, Fireworks, Hugging Face, Vercel AI Gateway, Cloudflare AI Gateway, Moonshot, Kimi For Coding, MiniMax, Z.AI, Xiaomi MiMo, Prime Inference, OpenCode Go (its key can be the one OpenCode saved) + self-hosted OpenAI-wire endpoints | Keys in macOS Keychain; self-hosted tokens via `${VAR}` refs; account-scoped URLs (Azure resource, AWS region, Cloudflare account, GCP project) fill `${VAR}` from Settings / env |
| Documents | **IronCalc** (Rust) recalculates, **ExcelJS** renders | A run writes a real `.xlsx`; Klide opens it in a built-in sheet surface |
| Auto-install | `npx skills add <owner/repo>` | Skill install + uninstall via Rust commands |

## Repo layout

```
Klide/
├── README.md                  Project pitch + status
├── CLAUDE.md                  Short rules every session loads; points here
├── CONTEXT.md                 Domain language — reviews use this vocabulary; code drifts, not it
├── CHANGELOG.md               Notable changes per milestone
├── TODO.md                    Current milestone + shipped history
├── Ideas.md                   Future ideas + inspiration (git-ignored, local only)
├── Design.md                  Design system — tokens, themes, principles (mirror changes in styles/tokens.css)
├── docs/                      Contracts (tracked) + working notes (git-ignored, local only)
│   ├── HARNESS_CONTRACT.md        The harness trust model (modes, capabilities, permissions)
│   ├── KLIDE_HARNESS_SCHEMA.md    Tool interface schema
│   ├── KLIDE_MEMORY_SCHEMA.md     Project Memory entry + retrieval/MCP contract
│   ├── KLIDE_COORDINATION_SCHEMA.md  Run addressing, envelopes, replay — the coordination wire
│   ├── AGENT_COORDINATION.md      How Runs address each other — one journal, two doors
│   ├── MISSION_ORCHESTRATION.md   Agent dispatch of approved tasks, exact-attempt inspection, and limits
│   ├── MEMORY_ENGINE.md           All-in-one memory architecture + PR sequence
│   ├── KLIDE_RUN.md               `klide run` — Klide's own agent as a CLI: command, behaviour, slices
│   ├── MODEL_ROUTING.md           Auto model routing — the rule, the wire, what it deliberately is not
│   ├── CONVERSATION_STORE.md      The conversation index: localStorage → JSON files → SQLite, migrations, failure behaviour
│   ├── SOFTWARE_FACTORY.md        The factory that builds Klide (PR reviewer) + Klide as its control panel
│   └── (local only)               adr/, delegate replay, competitors, website plans
├── preview/                   Throwaway browser harnesses for single surfaces (vite, no Tauri)
├── schemas/                   Versioned JSON Schemas for durable/wire contracts
├── src/                       React + TypeScript frontend
│   ├── main.tsx                 React boot
│   ├── monaco-setup.ts          Self-host Monaco from the npm bundle (no CDN fetch)
│   ├── App.tsx                  Root layout — composes view/panel/editor state; threads props
│   ├── theme.ts                 8 themes + Monaco theme defs
│   ├── styles/tokens.css        CSS custom properties + design primitives
│   ├── icons.tsx                App-wide icon vocabulary, one weight lever (Phosphor Light; brand/file marks stay hand-drawn)
│   ├── zLayers.ts               Z scale for root-level overlay stacking
│   ├── shortcuts.ts             Keyboard shortcut registry (names + displayed keycaps)
│   ├── settingsStore.ts         Declarative persisted-settings catalog + useSetting
│   ├── settingsNavigation.ts    Registered-opener seam — a data module can request a Settings section
│   ├── designNavigation.ts      Registered-opener seam — ⌘⇧B/⌘⇧D/palette/result card open the app preview or Design mode on the most recently used conversation
│   ├── attachmentNavigation.ts  Registered-opener seam — a kept PDF's card opens the document viewer
│   ├── conversationNavigation.ts Registered-opener seam — a toast can open a conversation (or reattach a live Delegate PTY)
│   ├── persistedStore.ts        The one persisted-store contract (get/subscribe/mutate) under the run-data stores
│   ├── openFiles.ts             The files open in the editor: one tab per file, save, reload, conflicts (drawn by hooks/useEditorTabs.ts)
│   ├── confirmAction.ts         The one way to ask before something hard to undo (never window.confirm)
│   ├── toast.ts                 Global notification bus (surface: components/ToastHost.tsx)
│   ├── errors.ts                errMessage — readable text from any thrown value
│   ├── time.ts                  Shared elapsed-span + relative-time formatters
│   ├── fileSearch.ts            The one fuzzy file-path ranking (⌘P + @file picker)
│   ├── dragSession.ts           One reusable mouse-drag session for resize handles
│   ├── editorLanguage.ts        Extension → Monaco language id, single table
│   ├── lsp/                     Code intelligence — client.ts (JSON-RPC, no Monaco), convert.ts (protocol ↔ Monaco shapes), editor.ts (sessions, documents, Monaco providers), status.ts (status-bar words)
│   ├── terminalTheme.ts         One xterm theme/font/ANSI palette for every terminal surface
│   ├── terminals.ts             Terminal tab store that survives panel remounts
│   ├── tauriEvents.ts           Listener scope owning async Tauri event registrations
│   ├── workspaceFs.ts           Workspace-rooted fs invokes (join, list, read)
│   ├── projectPaths.ts          Path normalization + project/worktree ownership checks
│   ├── recentFolders.ts         Recent-folder ordering (remember on open, promote on work)
│   ├── focusHistory.ts          Rail order memory — agent groups hold their place while rows follow recency
│   ├── editorContext.ts         What the chat sees of the editor: open file, selected lines, errors; ⌘L hands lines over
│   ├── railSelection.ts         Which rail row is 'you are here' — the click wins until the panel binding knows it
│   ├── pinnedConversations.ts   Rail pins — a persisted id list, pinned rows lead their provider group
│   ├── conversationMachines.ts  Cache of where a conversation runs (Rust owns it: agent/placement.rs) plus legacy tmux entries; plus the start stage's choice
│   ├── railDestinations.tsx     Foot-of-rail destinations shared by both rails
│   ├── modelIdentity.tsx        Model → display name + logo (modelBrand.tsx: maker mark + link)
│   ├── favModels.ts             Shared starred-model list
│   ├── runs.ts                  Agent run data layer
│   ├── runIsolation.ts          Default worktree-per-run policy — branch naming, local fallback
│   ├── runningConversations.ts  Which conversations have a live Harness Run right now (rail marker)
│   ├── runLedger.ts             Unified run ledger — merges tasks/convos/transcripts
│   ├── runPresentation.ts       The one status vocabulary: run state → word + tone
│   ├── runInspection.ts         Mission Control detail-subject resolution + lineage
│   ├── races.ts                 Persisted race-group membership + pub/sub
│   ├── tasks.ts                 Delegated tasks
│   ├── klideConvos.ts           AI panel → Mission Control pub/sub
│   ├── transcripts.ts           Pure conversation compaction + markdown export
│   ├── delegates.ts             The Delegate catalog mirror — ids, labels, binaries, accounts flag (pinned to Rust delegate::catalog() by a drift test; delegateLabel is the one label source)
│   ├── delegateStatusNotify.ts  Delegate-status events → toasts under a noise policy
│   ├── diffComments.ts          Line-anchored diff comments sent back to running agents
│   ├── customProviders.ts       Self-hosted OpenAI-wire providers (customCli.ts: user CLI agents)
│   ├── gateway.ts               opencodex proxy registered as one self-hosted endpoint
│   ├── ipc/deepLink.ts          `klide://` link actions + drain (servicesMenu.ts: the Ask Kit toggle, klideSkill.ts: the /klide skill toggle)
│   ├── ipc/connectors.ts        connectors_* wire — the MCP servers Klide connects to (store, discover, probe, GitHub preset, pool status)
│   ├── ipc/machines.ts          machines_list / machine_check — Remote machines from ~/.klide/machines.json and their readiness facts
│   ├── memory.ts                Project Memory data layer: entries, the one review inbox, Tidy (+ memorySearch.ts)
│   ├── gitStatus.ts             The one git-status store — one poll per root, identity changes only with the tree
│   ├── gitGraph.ts              Lane layout for the commit graph (gitTypes.ts: wire types)
│   ├── gitReview.ts             Pure Git Review policy — derivations + mutating-action outcomes
│   ├── gridLayouts.ts           Freeform grid layouts (layouts.ts: fixed presets)
│   ├── panelLayout.ts           Floating panel rect store
│   ├── skills.ts                Skills store (loader + auto-grant)
│   ├── worktrees.ts             Worktree wire types + setup notices
│   ├── contextTray.ts           Project context snapshot for the composer
│   ├── agentHandoff.ts          Handoff summaries from conversation messages
│   ├── artifacts.ts             What a Run left behind that a surface can open (files, diffs, documents)
│   ├── spreadsheets/            Workbook seam — paths.ts (routing, engine-free), files.ts (load/save), workbook.ts (ExcelJS + formulas); limits in its README
│   ├── documentAppLogo.tsx      App marks for document types (pdf, xlsx, docx, pptx)
│   ├── gitStatusMark.ts         A changed file's git status → the one letter, colour and word
│   ├── conversationDrag.ts      Dragging a conversation out of the rail onto the Focus canvas
│   ├── reflectionLevels.ts      Reasoning-effort vocabulary (Rust owns which levels a model has)
│   ├── todoHistory.ts           How one step in an agent's plan reached its state
│   ├── testStorage.ts           Test-only in-memory localStorage shim shared by specs
│   ├── ipc/                     Typed Tauri command wire — one module per family, drift-tested
│   │   ├── git.ts                 Every git_* / github_* / create_pr command + wire types
│   │   ├── delegatePty.ts         Delegate PTY commands, events, reattach/replay handshake
│   │   ├── aiProviders.ts         Provider key status, model metadata, local-server start
│   │   ├── delegates.ts           delegate_catalog — the adapters' facts over the wire (src/delegates.ts is the pinned mirror)
│   │   ├── storage.ts             app_storage_* — the folders Klide writes for itself, measured
│   │   ├── pdf.ts                 pdf_extract_text (raw-body bytes, name header) + attachments_root
│   │   ├── design.ts              design_canvas_* — put a local dev server on Design mode's canvas
│   │   └── gateway.ts             opencodex proxy lifecycle — installed, running, start/stop
│   │   ├── hermes.ts             Hermes settings + `harness_source_support` / `harness_source_models` / Nous login wire + `.env` override scan/align + Hermes's own setup (read, set model)
│   ├── hooks/
│   │   ├── useFlipIndicator.ts  Shared FLIP animation for rail/tab indicators
│   │   ├── useEditorTabs.ts     The editor's tabs on screen: auto-save timing, when to look at the disk (rules in src/openFiles.ts)
│   │   ├── usePanelLayout.ts    Workbench size + panel rects + AI-panel list
│   │   ├── useAiPanelFleet.ts   Reducer for panel handoffs, resume targets, race watch tabs
│   │   ├── useArtifactInspector.ts Artifact Inspector docking state
│   │   ├── useCustomProviders.ts React subscription to the custom-provider store
│   │   ├── usePortalMenu.ts     Body-portaled dropdown state
│   │   ├── useSurface.ts        The Surface — which screen the app is on (Welcome / Focus / workbench)
│   │   ├── useUserInfo.ts       Cached local + GitHub identity for the rail footer
│   │   ├── useMemoryReviewCount.ts How many Memory notes wait for review — the Library row's "3 to review"
│   │   └── useFailedScheduleCount.ts How many schedules failed — Mission Control's row and Scheduled tab ("1 failed")
│   ├── components/
│   │   ├── design/              App preview + Design mode — DesignMode.tsx (the pane: page, inspector, comments, review bar), PreviewHost.tsx (keeps the pages alive above conversation switches, one tab per server or pull request) + previewTabs.ts (which one gets which tab) + PaneFrame.tsx (the card itself: width, expand, slide) + InspectionSharing.tsx (an agent asks to see or use the page) + previewComparison.ts (before/after) + designReview.ts (review → Kit task, page tokens → scales)
│   │   ├── pr/                  A pull request — PrPane.tsx (its tab beside the conversation) + prParts.tsx (checks, timeline, shared with GitReview) + GithubMarkdown.tsx + PrFind.tsx (⌘F; the bar is FindBar.tsx and the marking src/findText.ts, both shared with the conversation); what the agent is asked lives in src/pullRequest.ts
│   │   ├── WorkspaceRail.tsx    The app's one sidebar — folder card, actions, conversations (Sections / Agent), one-line foot; shared by Focus + workbench
│   │   ├── WhereItRuns.tsx      "Where it runs" — the logic behind Focus's InlineMenu over the start composer: This Mac or a Remote machine (Claude Code in tmux over SSH)
│   │   ├── ActivityHeatmap.tsx  52-week run activity grid
│   │   ├── AiPanel.tsx          AI chat panel host + run interaction surface
│   │   ├── AnchoredWorkbench.tsx Anchored layout shell — sidebar, tabs, editor, terminal, AI panels
│   │   ├── ArtifactInspector.tsx Dockable Monaco viewer for run artifacts (files, diffs, checkpoints)
│   │   ├── CheckpointPanel.tsx  Per-run file checkpoint rollback UI
│   │   ├── CommandPalette.tsx   Cmd+P / Cmd+Shift+P modal
│   │   ├── ContextMenu.tsx      Right-click context menu
│   │   ├── DiffModal.tsx        Blocking approve/reject modal for one pending agent edit
│   │   ├── diffView.tsx         The one diff renderer — gutters, word highlights, line comments
│   │   ├── DiffViewerPanel.tsx  Read-only side-by-side Monaco diff panel
│   │   ├── DocumentViewer.tsx   Read-only viewer for a document Klide can't edit (PDF, deck) via Quick Look
│   │   ├── EditorArea.tsx       Monaco editor wrapper
│   │   ├── fileMarks.tsx        Agent-file star + shared file-type icon set
│   │   ├── FileViewerPanel.tsx  Read-only Quick View overlay
│   │   ├── FloatingPanel.tsx    Free-floating, resizable, draggable panel shell
│   │   ├── FocusMode.tsx        Chat-first fullscreen surface — project rail, start stage, composer
│   │   ├── FocusGitIsland.tsx   Compact git lane-graph island on the Focus canvas
│   │   ├── GitReview.tsx        Full-view Git workbench (staging + diffs + PRs)
│   │   ├── GitHistoryGraph.tsx  Memoized commit lane graph with density zoom
│   │   ├── GridLayoutBuilder.tsx Drag-and-drop grid layout editor (GridWorkbench.tsx renders it)
│   │   ├── HoverPopover.tsx     Generic delayed hover popover
│   │   ├── ImageView.tsx        Read-only image preview in the editor
│   │   ├── InlineNameInput.tsx  The one in-place name editor — Explorer rename and conversation rename
│   │   ├── InlineCommandReview.tsx Inline approval card for shell/network commands + allowlists
│   │   ├── InlineDiffReview.tsx Inline hunk-peek edit review — apply, reject, request changes
│   │   ├── Kbd.tsx              The single keycap renderer (KeyboardShortcuts.tsx: cheatsheet overlay)
│   │   ├── LayoutBento.tsx      Layout picker widget (LayoutCanvas.tsx: visual layout editor)
│   │   ├── lazySurfaces.tsx     The heavy surfaces (Monaco, xterm, sheets) loaded on first render, not first paint
│   │   ├── markdown.tsx         Hand-rolled markdown renderer (code highlighting, tool markers)
│   │   ├── visualHtml.ts        Sanitize + scope model-authored markup for the inline visualizer
│   │   ├── LibraryModal.tsx     The Library — Foundations (Project Memory) / Skills tabs in one centered window (MemoryPanel.tsx: the Foundations body; library/: the parts and CSS both tabs share)
│   │   ├── MissionControl.tsx   Run board, attention/review, races + delegate handoff
│   │   ├── MissionControlSkeleton.tsx Geometry-matched loading skeleton
│   │   ├── missionControl/glyphs.tsx Mission Control's source marks + action glyphs, out of the board file
│   │   ├── missionControl/MissionViewTabs.tsx Runs / Scheduled — Mission Control's two views, the same tab strip in both headers
│   │   ├── MissionGraph.tsx     Mission dependency graph view + dependency editing
│   │   ├── MissionFlow.tsx       Shared Mission plan canvas (conversation + Mission Control)
│   │   ├── ProfileModal.tsx     Local IDE profile (avatar + identity + workspace)
│   │   ├── SearchPanel.tsx      Find-in-files results
│   │   ├── SettingsPanel.tsx    Settings shell (sections live in settings/)
│   │   ├── settings/            accounts, apiKeys, connectors, controls, customProviders, gateway, icons, localServers, stats, storage
│   │   ├── Sidebar.tsx          File explorer tree
│   │   ├── SkillsModal.tsx      Skill editor + install + provenance groups
│   │   ├── SplitPane.tsx        Vertical/horizontal split shell
│   │   ├── SpreadsheetViewer.tsx The built-in sheet surface — tabs, formula bar, keyboard nav, Add to chat
│   │   ├── StatusBar.tsx        Bottom bar — file/lang/branch/notice
│   │   ├── TabBar.tsx           Open file tabs (FLIP-animated underline)
│   │   ├── TerminalPanel.tsx    xterm.js + Rust PTY (floats as a card in Focus)
│   │   ├── ToastHost.tsx        The single toast surface for src/toast.ts
│   │   ├── TodoStrip.tsx        Project-wide todo list strip
│   │   ├── Tooltip.tsx          Portaled themed tooltip (replaces native title)
│   │   ├── WelcomeScreen.tsx    Start/resume surface — recents, clone, new project
│   │   ├── WorktreesModal.tsx   Worktree list — open-in-panel, merge, remove
│   │   └── ai/                  Extracted AI panel modules
│   │       ├── types.ts           Msg, QueuedTurn, stored Conversation
│   │       ├── icons.tsx          Provider logos, action icons, brand colors
│   │       ├── utils.ts           Token estimate, persistence helpers
│   │       ├── system-prompt.ts   buildSystemPrompt (Kit persona)
│   │       ├── ChatMessage.tsx    renderMessageBody
│   │       ├── MessageActions.tsx Hover per-message actions (copy, retry, branch, edit)
│   │       ├── ModelPicker.tsx    Portaled model selector (filter, favorites, keyboard)
│   │       ├── hermesOwnSetup.ts  What Hermes runs on by itself — one caption from its config model + `.env` key names (never values)
│   │       ├── HarnessModelPicker.tsx A Delegate's nested model control — category → source → model — writes the routed string; favourites shared with the base picker
│   │       ├── replayConversation.ts On-disk transcript → resumable panel Conversation
│   │       ├── transcriptReducer.ts  Live Msg[] view of one run's fold (region splice, stable refs)
│   │       ├── turnDriver.ts      Streaming state machine for one turn
│   │       ├── runController.ts   The panel's one owner of the turn queue, the live Run attachment and the gate table — no React
│   │       ├── editNotApplied.ts  The one notice that an accepted edit did not reach its file
│   │       ├── turnAssembly.ts    Any origin (composer, Focus, retry, edit, card…) into one turn, and what it may take from the composer
│   │       ├── runRequest.ts      The Settings limits and system prompt every Run starts with
│   │       ├── conversationSession.ts Atomic live Conversation identity
│   │       ├── contextBudget.ts   Context-window accounting + auto-compaction threshold
│   │       ├── autonomyLadder.ts  Mode choices + the Goal policy cycle (review/auto/full)
│   │       ├── panelHost.ts       App↔AiPanel contract — identity, handoffs, resume policy
│   │       ├── workspaceFiles.ts  Bounded file walk for @mentions
│   │       ├── summarize.ts       Summarize-and-handoff + auto-skill detect
│   │       ├── attachments.ts     Drop/paste rules — image → data URI, doc → text, PDF → its text per page (Rust), refuse binaries (AttachmentTray.tsx: staged strip)
│   │       ├── sight.ts           The composer's half of eyes for a blind model — may a photo be dropped, what the hint says, who looked
│   │       ├── conversationNaming.ts When a run asks for a name — first turn, nobody named it, not a subagent — and the pinned pair
│   │       ├── toolRuns.ts        Everything before the answer folds to one line — "Worked for 19s ›" over a hairline, opened for the rows
│   │       ├── CompletionCard.tsx A finished run's evidence — what changed, what it ran, documents to open
│   │       ├── QuestionCard.tsx   A question the run is waiting on, answered in place
│   │       ├── MissionCard.tsx    Plan approval, worker routes, gates and recovery in the conversation
│   │       ├── MissionTaskEditor.tsx Draft task details, acceptance criteria and dependencies
│   │       ├── canvasColumn.ts    What the Focus side panel takes from the conversation, as a rule
│   │       ├── SidePanelTools.tsx The side panel's button and pop-up; islandColumn.css is its sheet, useColumnFold.ts its exit
│   │       ├── WorkingRow.tsx     The one 'still working' row under a streaming turn
│   │       ├── PeerLink.tsx       Two conversations talking: this thread's mark, a hairline, the peer's
│   │       ├── coordinationPeers.ts Who a conversation is talking to, and what to call them
│   │       ├── SlashMenu.tsx      The `/` listbox both composers float (slashCommands.ts: the vocabulary)
│   │       ├── promptHistory.ts   ↑ / ↓ walk this conversation's own prompts, draft stashed
│   │       ├── streamPacer.ts     Reading cadence for a streamed answer — bursts in, prose out
│   │       ├── modelSelection.ts  Which model a live Conversation is on, and what may change it
│   │       ├── modelActivationPolicy.ts Metadata reads must not wake a cold local model
│   │       ├── leavingRun.ts      What leaving a conversation does to the Run working in it
│   │       ├── conversationOriginHeal.ts Repair Stored conversations whose Provider metadata was overwritten
│   │       ├── sidePanelInset.ts  How much room the canvas column takes from the conversation
│   │       ├── summarizePrompts.ts The pure half of summarize-and-hand-off — prompts + parsing, no IPC
│   │       ├── storedConversations.ts The conversation index (on disk via conversation_store.rs, hydrated before first render; localStorage off-Tauri) + panel binding + title rule
│   │       ├── ConversationHistory.tsx / DelegateTerminal.tsx / RaceFollowUpBar.tsx
│   └── agent/
│       ├── types.ts             Agent protocol types (events, diffs, permissions)
│       ├── providers.ts         Picker rows — every builtin derived from providerCatalog.ts; adds only `auto` and the custom/CLI shapes
│       ├── providerCatalog.ts   The one TS door onto the Rust Provider registry (label, group, default, presets, key env, brand, caps)
│       ├── providerCatalog.generated.ts  GENERATED mirror of the registry rows — written by a Rust test, never edited
│       ├── harnessSource.ts      The routed model string on the TS side — parse / build, and what an agent-menu pick means in a Delegate thread (route / refuse / switch)
│       ├── harnessModelSources.ts The nested source menu's groups (API / Local / Self-hosted / Subscription) derived from the shared catalog
│       ├── client.ts            Frontend agent harness client
│       ├── foldEvents.ts        Sole owner of folding AgentEvent[] into conversation rows
│       ├── completion.ts        Evidence for one completed attempt, from the shared transcript fold
│       ├── pendingGates.ts      What a run is waiting on, recovered from its transcript
│       ├── coordination.ts      Coordination journal data layer — snapshot, peers, envelopes
│       ├── missionBoard.ts      The one projection from MissionState + live runs into board/graph rows
│       ├── race.ts              Same-task multi-run dispatch into isolated worktrees
│       ├── durableMissions.ts   Mission IPC + Markdown/events → MissionState projection
│       ├── missionHarness.ts    MissionState reducer (projection model, not a second loop)
│       ├── missionGraph.ts      Pure mission dependency graph — layers, edges, cycle detection
│       ├── planner.ts           Decomposes a goal into routed-ready tasks
│       ├── routingPolicy.ts     Deterministic tier/model routing
│       ├── budgetLedger.ts      Mission cost/time/retry envelopes + spend ledger
│       ├── capacityPlanner.ts   Concurrency slots per run kind — admit, queue, defer
│       ├── validationContracts.ts Validation contract model — checks, reviewers, status
│       ├── advisor.ts           Advisor escalation config (advisorConsult.ts: nested one-shot run)
│       ├── subagents.ts         Subagent @mention menu (roles mirror Rust agent::subagents; workers are the Delegate ids)
│       └── tools.ts             Frontend tool list fetcher (fetches from Rust)
└── src-tauri/                 Rust backend
    ├── Cargo.toml
    ├── src/
    │   ├── main.rs               Entry point (also the `klide ptyd` daemon entry)
    │   ├── lib.rs                Command registration + thin Tauri glue, AI chat dispatch, fs ops, app menu
    │   ├── cli.rs                Login-shell binary resolution + subscription-CLI install/auth status
    │   ├── preview_snapshot.rs   A picture of the app preview's own rectangle in Klide's window (WKWebView; `preview_snapshot/portable.rs` for WebView2 and WebKitGTK)
    │   ├── design_canvas.rs      The app preview — finds the project's own server, runs its dev script, loopback proxy to a local dev server that injects design_agent.js (the picker) and pipes hot reload; loopback upstreams only
    │   ├── deep_link.rs          `klide://` links — new (pre-filled, never sent) / open file:line / project; parsed + path-checked in Rust, queued until the page drains them
    │   ├── services_menu.rs      "Ask Kit" Services Quick Action — installed/removed from Settings, opens `klide://new?prompt=`
    │   ├── klide_skill.rs        The `/klide` skill — SKILL.md in ~/.claude/skills (exact, `$CLAUDE_CODE_SESSION_ID`) + ~/.agents/skills (Codex/OpenCode/omp, newest session in the folder), both opening `klide://resume`
    │   ├── adapters.rs           Provider streaming trait + shared loop + 3 wire adapters (Ollama/OpenAI/Anthropic)
    │   ├── providers.rs          Provider registry — one row is the whole provider (wire, key, models, label, group, defaults, brand, caps); publishes itself to TS
    │   ├── custom_providers.rs   User-added self-hosted OpenAI-wire endpoints
    │   ├── harness_source.rs     The routed model string — `harness-source:{provider,model}` — a Delegate's intelligence chosen apart from the Delegate; support matrix + the CLI's model ref
    │   ├── source_endpoint.rs    A source id → base URL, wire (Chat / Anthropic / Responses), key resolved per request; a Subscription row is never a source
    │   ├── model_source_bridge.rs The loopback bridge a routed CLI talks to — one per (harness, source, model, cwd), random token, translated per request; opt-in real-CLI tests + one live OpenRouter run
    │   ├── anthropic_bridge_wire.rs Anthropic Messages ↔ Chat Completions (text, images, tools, stop reasons, streamed usage); unsupported blocks fail explicitly
    │   ├── responses_bridge_wire.rs OpenAI Responses ↔ Chat / Messages (namespaced functions, custom patch tools); streaming only, no hosted tools
    │   ├── claude_nous_bridge.rs Nous Portal via `hermes proxy start --provider nous` + the env a routed Claude Code gets (base URL, loopback token, model vars, thinking off)
    │   ├── hermes_settings.rs    Hermes's configured default source (~/.klide/hermes.json), the `hermes-source:` selection, source support
    │   ├── custom_cli.rs         User-defined CLI agents via command templates
    │   ├── machine_endpoints.rs  Self-hosted models a Remote machine may use: chosen per machine, tried from it, address + token kept with its API keys
    │   ├── machines.rs           Remote machines — ~/.klide/machines.json, Remote checkout mapping, SSH readiness probe, the `ssh -t … tmux new-session -A` spawn command
    │   ├── machine_connection.rs Machine connection — the one SSH option policy (batch / attached / setup), the cached host target, one-shot ssh/scp/git/wire calls behind a seam (OpenSsh + test Fake)
    │   ├── models.rs             Model discovery — list models; reads the Codex manifest + OpenAI-wire `/models` listings
    │   ├── model_capabilities.rs The one answer to what a model can do — window, tools, vision, reasoning levels, price class, maker; one order, one memo
    │   ├── pricing.rs            Hand-curated per-model list prices (the price class is the Provider's call)
    │   ├── accounts.rs           Snapshot/list/restore delegate CLI login credentials
    │   ├── machine_skills.rs     The Mac's own skills (~/.claude/skills, ~/.codex/skills) sent to a Remote machine before each remote turn, only when they changed; replaces/removes only what Klide sent (~/.klide/skills-sync)
    │   ├── machine_github.rs     GitHub as klide-bot on a Remote machine — App key behind the secret wall, 1-hour tokens for the Run checkout's repo in each Run child's env, `klide github-token` (token + git credential helper); never merges (the main ruleset + GitHub's no-self-approval)
    │   ├── secrets.rs            Klide's own secrets (provider keys, connector sign-ins) — Keychain in release, `~/.klide/dev-secrets.json` (0600) in debug so rebuilds stop prompting
    │   ├── git/                  mod.rs: git shell-outs · cmd.rs: the one git launcher (fixed settings; restricted folders: hooks off, paused on a non-plain repo config) · github.rs: gh seam, PRs, avatars, pinned identity
    │   ├── skills.rs             Filesystem-skill loader (4 dirs, provenance) + install/uninstall
    │   ├── local_servers.rs      Ollama / MLX local server start/stop/status
    │   ├── launch_readiness.rs   Can this provider+model start here now — ready / unsupported / needs login / offline / unknown, from the existing checks; rechecked before a worker or Mission attempt starts
    │   ├── gateway.rs            opencodex proxy process — install check, start/stop, Codex un-inject
    │   ├── conversation_store.rs The Stored conversation index in SQLite under app data — metadata + ordered messages, one-time JSON import; the renderer holds it in memory
    │   ├── connectors.rs         Connectors store (~/.klide/connectors.json) + read-only discovery from Claude Code / Codex / OpenCode config + `${VAR}` resolution + the GitHub preset
    │   ├── connector_pool.rs     Live connector sessions shared by every Run — lazy connect, reconnect on break, killed at exit
    │   ├── connector_oauth.rs    MCP OAuth for a remote connector — discovery, dynamic registration, PKCE on a loopback redirect, Keychain tokens + refresh; `${KLIDE_OAUTH}` resolves per request
    │   ├── connector_relay.rs    `klide mcp connectors` — the enabled connectors served to a Delegate CLI as a sibling MCP server (never under `klide`, so no allow rule covers it); answered by the app's pool over the bridge, no token leaves the app
    │   ├── lsp.rs                Language server processes — find, start, frame messages, stop; trusted folders only
    │   ├── search.rs             The walk behind quick open, find-in-files and the agent's grep/glob, and the scan behind both searches
    │   ├── workspace.rs          Workspace module — owns the Workspace-rooted invariant and the guarded write
    │   ├── workspace_trust.rs    Trusted folders (~/.klide/trusted-folders.json) — an untrusted folder opens restricted; read by git/cmd.rs
    │   ├── worktree_setup.rs     Per-workspace worktree bootstrap recipe (copy/link/port/script)
    │   ├── memory.rs             Project Memory schema, Markdown I/O, and local retrieval
    │   ├── spreadsheet.rs        File persistence for the sheet surface — containment and size, saved through the guarded write
    │   ├── pdf_text.rs           A dropped PDF's text, page by page — refuses scans and passwords by name
    │   ├── attachment_store.rs   Where a dropped PDF is kept — app data `attachments/<sha256>/<name>.pdf`, opened as a document root
    │   ├── favicons.rs          A link's site icon — the site's own `/favicon.ico` or the one its page names, never a third-party service; cached in app data `favicons/<host>.txt` and handed over as a `data:` URI
    │   ├── documents.rs          Open / Reveal / Refuse — what may leave the app, by kind, mode bits and header
    │   ├── run_documents.rs      Recover read-only document references from older transcripts
    │   ├── preview.rs            A picture of what Klide can't render (deck, PDF) via macOS `qlmanage`
    │   ├── storage.rs            Where the runs dir lives — user-choosable folder, validated moves, cache accounting
    │   ├── missions.rs           Durable Missions — authored specs, append-only events, drive loop (missions/isolation.rs: each attempt in its own worktree off `klide/mission-<id>`, fast-forwarded on acceptance)
    │   ├── durable.rs            Atomic + append-only write primitives for on-disk state
    │   ├── file_memo.rs          Parsed-file memo keyed on (mtime, len, epoch) — Delegate runs, Harness summaries, scrollback metas
    │   ├── blocking.rs           The one door for blocking work — spawn_blocking behind async commands + the sync-command drift test
    │   ├── pty.rs                Delegate PTY commands + host-choice rules (SessionHosting)
    │   ├── pty_host.rs           Tauri-free PTY session host — sessions, scrollback, reader loop
    │   ├── pty_daemon.rs         Detached `klide ptyd` server over a unix socket
    │   ├── pty_client.rs         App-side socket transport to ptyd (stubbed off-unix)
    │   ├── pty_wire.rs           Portable ptyd wire vocabulary — Request/Response/Event
    │   ├── pty_frame.rs          UTF-8 framing for PTY reads — a character split across reads stays whole
    │   ├── pty_io.rs             The two threads beside every PTY: output gathered to one event a frame, input queued
    │   ├── pty_spawn.rs          Pure Delegate spawn-spec assembly — adapter vs custom CLI, one-shot, Mission link, cwd rules, effort + MCP wiring
    │   ├── coordination/         mod.rs: Run coordination journal — registry, states, envelopes, results; one cross-process writer lock, a fold memoised forward · ops.rs: one core per operation (list/send/wait/cancel/read_result), one schema source, one reply text — the two doors only bind the actor
    │   ├── coordination_bridge.rs Loopback door Delegate CLIs use to reach the journal — actor bound from the PTY session, never the caller
    │   ├── mcp_server.rs         `klide mcp coordination` / `klide mcp connectors` — embedded stdio MCP servers a Delegate runs; relay every tool call to the bridge
    │   ├── loopback_server.rs    The accept-loop rules every tiny_http loopback listener shares — no body read on the accept thread, counted threads, parked past the cap
    │   ├── mcp_client.rs         Klide as an MCP client — one Session over stdio or Streamable HTTP: handshake, list tools, call one
    │   ├── delegate/             Adapter per CLI (claude_code/codex/opencode/omp) — each owns its home (config/data dirs honouring CODEX_HOME / CLAUDE_CONFIG_DIR / XDG), label, login, accounts flag + home.rs the Env seam + source scan + runs.rs shared types + chat.rs one-shot turns + chat_stream.rs structured-stream parsing + cli_commands.rs the CLI's own `/` commands + /config settings read + status.rs hook server
    │   └── agent/
    │       ├── mod.rs             Agent supervisor + run loop
    │       ├── run_host.rs        The one Run host door — placement (app vs ptyd), admission, spawn + backstop, card answers, the one "active" rule
    │       ├── cli_run.rs         `klide run` — the Harness as a one-shot CLI agent: Plan by default, `--work` / `--allow-commands`, every card refused, text or JSON out (docs/KLIDE_RUN.md)
    │       ├── daemon.rs          Background subscription chats — the Harness loop hosted in `klide ptyd`, survives app exit
    │       ├── daemon_client.rs   App-side proxy to those runs — start, reconnect, replay the durable gap, route Stop/approvals
    │       ├── stream_log.rs      Streamed output of a background turn — deltas merged per 150 ms, written without a disk wait
    │       ├── run_core.rs        Tauri-free turn prep — provider quirks, message assembly, compaction
    │       ├── routing.rs         The `auto` Provider → one concrete provider+model at run start (gate, rank, lock)
    │       ├── sight.rs           Eyes for a blind model — another model describes a turn's photos before a model that can't see them reads the turn
    │       ├── naming.rs          A name for a conversation nobody has named — who names it (never a bigger model than the thread's own), what a name is, one light call beside the first turn
    │       ├── tools.rs           Tool registry (schema + capability + execution, including native memory recall)
    │       ├── spreadsheet_tools.rs Native workbook Tools — recalculated and exported before review
    │       ├── artifacts.rs       What a command left behind — the dirty set bracketed around a run_command
    │       ├── process.rs         One lifecycle for every command a Run starts — process group, bounded capture, exit from wait() with a 1 s drain, cancel-aware wait (background.rs is its registry)
    │       ├── sandbox.rs         Containment for a command nobody read first — a macOS Seatbelt profile (writes by path, network on or loopback-only) wrapped around the shell by process.rs. A command the full-auto rung or a wildcard rule let run gets one (project, temp, tool caches; git hooks + config closed; no network beyond loopback unless Settings opens it) and can ask to leave it with `unsandboxed: true`, which always raises a card; a command a person approved runs as before. the switch is Settings › AI (`~/.klide/sandbox.json`, read in Rust so no run request can ask for less); `KLIDE_COMMAND_SANDBOX=0` also turns it off
    │       ├── ci_watch.rs        Watch CI — the scheduled service polls `gh` for your open PRs; a check that fails after the switch starts one read-only Run per commit with the failed log excerpt, plus a macOS notification
    │       ├── hooks.rs           Project hooks — `.klide/hooks.json` runs the person's own commands before a tool call (non-zero refuses it), after one, and when the Run settles. Nothing runs until a person allows that exact text (sha256 kept in app data; no rung answers the card; only a conversation is asked), and every hook runs in the command sandbox
    │       ├── compaction.rs      Summary compaction — the cut, the notes, what a marker keeps (`effective_events`)
│       ├── retained.rs        Retained tool outputs — a huge result becomes addressable, not inlined
    │       ├── tool_handlers.rs   Per-capability call ceremony — permission gates, pauses, checkpoints
    │       ├── checkpoints.rs     Rollback snapshots for applied edits — format, atomic save (a failed save is reported in the tool result), list, revert, accept, and their commands
    │       ├── connector_tools.rs `connector_tools` / `connector_call` — the enabled connectors as two Tools, gated by the target tool's read-only hint
    │       ├── delivery.rs        Everything the operator didn't type (peer mail, observer completions) — one nonce-fenced renderer
    │       ├── conversation_search.rs Workspace-scoped search over prior Harness transcripts
    │       ├── glob_match.rs      Shared */? matcher (glob tool + command allowlist)
    │       ├── permission.rs      Permission engine — classify, prompt, remember, persist
    │       ├── preview_inspect.rs `preview_inspect` / `preview_act` — the Run's end of a request the window answers: nonce, wait, one claim per action, result text
    │       ├── permission_relay.rs A Delegate CLI's own permission prompt (Claude Code `--permission-prompt-tool`), raised on the Harness card of the bound Run — same event, slot, scopes
    │       ├── approval_store.rs  HEAD-fingerprinted persisted project approvals
    │       ├── command_allowlist.rs Per-project run_command approvals + wildcard rules
    │       ├── network_allowlist.rs Per-project network target approvals
    │       ├── failure_budget.rs  Crash-loop quarantine for repeatedly failing runs
    │       ├── steering.rs        Repeated/failing tool-call detection → steering nudges
    │       ├── subagents.rs       Subagent roles, workers (a Delegate as the child), worker branch + prompt — the source of truth
    │       ├── evidence.rs        Run summary + transcript → Markdown evidence
    │       ├── eval.rs            Test-only golden scenarios over the real tool path
    │       ├── todo.rs            On-disk agent TODO list + mutation events
    │       ├── types.rs           Agent types (events, diffs, summaries)
    │       ├── opened_prs.rs      Which PRs a conversation opened, read from its transcript
    │       ├── transcript_facts.rs Title, latest turn and open cards, folded once for every reader
    │       └── transcripts.rs     Transcript persistence (JSONL, durable appends + atomic summaries)
    └── capabilities/
```

## Architecture

### Three surfaces, one state

Klide opens on the surface that matches the task; all three share the same
runs, transcripts, conversations, and review state.

- **Welcome** (`WelcomeScreen.tsx`) — start or resume a project: recents,
  clone, new project.
- **Focus** (`FocusMode.tsx`) — chat-first fullscreen: one centered
  conversation (an `AiPanel` `variant="focus"`, never a duplicate chat
  implementation), a Git island, and the shared terminal docked
  *under* the canvas so run subscriptions keep streaming while you shell.
  Its picker offers every provider the workbench does — **delegate CLIs
  included**, so a Claude Code or Codex subscription can start a Focus
  conversation without an API key anywhere in Klide.
- **Workbench** (`AnchoredWorkbench.tsx`) — the editor-first IDE layout, plus
  free-mode floating panels, fixed presets, and the grid builder.

The sidebar is one `WorkspaceRail`, rendered once by `App.tsx` for every
surface — Focus included, so switching mode morphs the foot icon and leaves the
column standing rather than remounting it. Focus differs only in the `nav` and the
conversation handlers. The Explorer is not part of the rail: the anchored
workbench draws it as its own column beside the rail, free mode as a drawer.

Icons across every rail come from `src/icons.tsx` (Phosphor Light behind an
`Icon` primitive, one weight lever). Provider logos, file-type marks and
AgentMark stay hand-drawn.

### One agent loop (Rust harness unified)

The agent loop lives **exclusively in Rust** (`src-tauri/src/agent/mod.rs`). AiPanel is a pure view that starts runs and renders the `AgentEvent` stream. Mission Control reads the same events.

```
AiPanel (view) → startAgentRun() → Rust run_agent_loop()
    ↑                                     ↓
    └── AgentEvent stream ←───────────────┘
         (deltas, tool calls, diffs, results)
```

- Plan / Work modes all go through the harness (Work is the `goal` tier, the default; `chat` is the tool-less collapse; `/goal <objective>` is one Work turn with a finish line)
- Write tools pause for diff review via `tokio::sync::oneshot` channels
- Diff approval triggers `agent_resolve_diff` → harness continues
- Default tool-turn cap 50 (configurable), cancellation via `CancellationToken`, auto-compaction on a recency + token-budget trigger (trim, then summarize — `compaction.rs`)

### Mission Control → AI panel handoff

Mission Control rows for CLI runs (claude-code / codex / opencode) carry a "Resume" / "Open in {CLI}" action that doesn't open a separate terminal — it asks the parent (`App.tsx`) to spawn a fresh AI panel pinned to the chosen delegate. The AI panel's `initialProvider` / `initialResumeSessionId` / `initialTask` props land the TUI in the right state on mount. The detail pane is transcript + metadata only; the TUI lives in the AI panel.

### Delegate session replay (scrollback + reattach)

Delegate PTYs (Claude Code / Codex / OpenCode / Oh My Pi) keep running in Rust
after their `DelegateTerminalSurface` unmounts. Each session holds a capped
256 KB `Scrollback` ring buffer + a monotonic chunk `seq` (`pty.rs`); every
`delegate-pty:data` event carries its `seq`. On (re)mount the terminal calls
`delegate_pty_snapshot` to repaint history, then dedupes live chunks by `seq` —
so a panel switch no longer returns a blank terminal. Mission Control shows a
**Live now** strip (`delegate_pty_live_sessions`) with a **Reattach** action that
opens an AI panel bound to the session's conversation id (`initialConversationId`)
so its terminal reconnects + replays — distinct from "Resume", which `--resume`s
an on-disk run. The live PTY remains process-owned, while its bounded scrollback
and spawn metadata are mirrored to disk so Recent sessions can repaint history
after an app restart. Full design + roadmap: `docs/delegate-session-replay.md`.

### Project Memory (handoff notes)

Durable end-of-session notes in `<workspace>/.klide/memory/` so a future agent (or future you) can pick up where the last session stopped.

- **Storage** — `src-tauri/src/memory.rs` writes one versioned markdown file per entry with machine frontmatter (kind, review state, tags, source refs, supersession, Run/provider metadata) + structured body (Goal / Plan / Decisions / Files touched / Next steps / Notes). Markdown is authoritative; retrieval is local and deterministic. Commands: `memory_write`, `memory_list`, `memory_read`; Harness Tools: `memory_search`, `memory_read`.
- **Frontend** — `src/memory.ts` typed data layer; `MemoryPanel` is the list+detail body; it is the Foundations tab of `LibraryModal`, the centered Library window that also holds Skills (`SkillsModal` embedded). Users see Project Memory as **Foundations**.
- **Trigger** — the AI panel header has a "Summarize" bookmark button (`src/components/ai/summarize.ts`) that calls the model once with a structured prompt, parses the response, and writes via `memory_write`. The first user message becomes the title; file paths are extracted from the conversation; the model produces Notes + Decisions + Goal.

### Documents (a run makes a real workbook)

A Goal run can produce a file a person opens, not a description of one. Two
native Tools own that. `write_spreadsheet` creates or patches an `.xlsx` —
IronCalc recalculates in Rust before review, a formula error blocks the save,
and the exported bytes are produced *before* the change is ever proposed. The
read-only `inspect_spreadsheet` returns paginated cells, formulas, results,
errors, and the hash an update has to present. A create never overwrites; an
update rechecks the exact bytes at apply time. Neither Tool needs a shell, an
Excel install, or the network.

The bytes ride the write path that already exists: a `DiffProposal` carries an
optional binary payload beside its readable cell diff, so a workbook goes
through the same approval, the same rejection memory and the same checkpoint as
any other edit, and rollback restores the original bytes.

`.xlsx` and `.sheet.json` open in Klide's own sheet surface
(`SpreadsheetViewer`, lazy behind the `vendor-spreadsheet` chunk the entry never
preloads): worksheet tabs, formula bar, keyboard navigation, paste, undo, and
**Add to chat** for a cell's reference and value. This is local recalculation of
common formulas, not Excel parity — charts, pivots, macros and full layout
fidelity are out, and the limits are written down in
`src/spreadsheets/README.md`. A completion card lists documents as things to
open, and `agent_run_document_references` recovers files an older transcript
only mentions, without claiming the run created them. What a *command* left
behind is a separate question, answered by bracketing the workspace's dirty set
around the command (`agent/artifacts.rs`). `documents.rs` decides Open / Reveal
/ Refuse; the webview only picks a surface.

### Where the product is (v0.9.0 released 2026-12-20)

0.9.0 (2026-12-20) opened Kit in the terminal (`klide run` with no task),
let Claude Code, Vibe, Codex and OpenCode carry their own session across
machine moves (and let an agent request one), added the workspace feed,
simplified project memory into Foundations with Tidy up, gave runs a
spending cap and outcomes, prepared and sandboxed Linux servers with their
own scheduled-run clock, added Night shift scans, and shipped the phone
companion as a preview.

0.8.1 (2026-12-10) let Claude Code's background tasks wait in the composer
tray (with Send now and a live GitHub card), gave Claude Code Full auto,
finished the Workspace strip (close, drag, outline), gave each connector an
audience, moved Kit's sub-agents into the tray, gave frontier models a lean
Kit prompt, and split placement, machine readiness and machine connection
into one module each.

0.8.0 (2026-12-08) brought the Workspace style (every open project across
the top, in Focus and the anchored workbench), klide-bot's night shift
(Remote machines open PRs as klide-bot, a morning recap, `@klide-bot merge` /
`fix` from the thread; it never merges on its own), conversations that move
to a Remote machine and back with a visible fallback to This Mac, key sync
held in the Run host's memory, parallel Mission tasks each in a worktree,
Antigravity as the eleventh Delegate, and completion contracts only before
an edit.

0.7.2 (2026-11-25) added `klide run` (the Harness as a one-shot CLI, which
@klide-bot now runs on in GitHub Actions), connectors for every Delegate CLI
through `klide mcp connectors`, native per-agent permission modes, Watch CI
cards that follow a failure to its end, per-repository Remote setup, a stable
local signing identity, and a batch of security and performance fixes.

0.7.1 (2026-11-21) added Vibe (Mistral's CLI) as the tenth Delegate, the
Connectors grid with MCP OAuth sign-in and the composer "+" menu, Watch CI
(a failing check on your PR → read-only diagnosis → Fix it worktree), and
guided machine setup with live progress.

0.7.0 shipped Library (Memory / Skills / Foundations), the Sections / Agent
conversation sidebar, Scheduled under Mission Control, worker setup/checkCommand
and merge/discard controls, Delegate sub-agent trays, Design mode (`⌘⇧D`),
Settings → Machines with Tailscale discovery and native Remote conversations
over SSH (host installed on Linux / macOS / Windows; Claude Code over SSH/tmux
still offered), approved project hooks, workspace trust, and default-on macOS
containment for unreviewed native commands. See README and the feature guides
for scope.

v0.5 closed on 2026-07-21, and the v0.6 line has cut five patch releases:
v0.6.1 — Subscriptions and Reach (2026-08-23), v0.6.2 — Memory, Routing,
Recovery (2026-09-11), v0.6.3 — Coordination and Documents (2026-09-12),
v0.6.4 — Workers, Connectors, Visuals (2026-09-20), and v0.6.5 — Shells,
Watchers, Links (2026-09-23). The patch line then ran to 0.6.11 (2026-10-26): `/goal` checks that fail end the run, Memory proposes lessons (0.6.6); llama.cpp at 16k + Llama app + the local benchmark (0.6.7); Sight, shared admission/crash recovery for app and background runs, the Memory inbox (0.6.8); OpenCode 2 (0.6.9); Amp / Cursor / Factory / Hermes as CLI providers and Hermes on any source (0.6.10); any agent on any intelligence, prompt caching + Rust compaction, Copilot, background workers, Auto rungs, the SQLite conversation store, PDF drop and `/btw` side questions (0.6.11, 2026-10-26). v0.7.0 (2026-11-18) opened the next line: Remote machines, the command sandbox + hooks + workspace trust, worker validation and the sidebar rework.
Mission Control is the operations surface for Harness runs and Delegate runs;
review evidence, worktree fleets, mission chaining, subagents, advisor
escalation and two-agent races are shipped; `auto` resolves to one concrete
provider+model in Rust at run start; Project Memory is recalled natively; Runs
address each other through one journal; and a Run writes real workbooks the app
opens. A Run can also hand a task to another CLI agent as a worker, Klide
connects to the MCP servers you already configured elsewhere, and an answer can
draw a picture in the conversation. A Run can start a command in the
background and be woken when it exits, a delegated subagent is watched live,
and a URL, a rooted path or a file of the open project named in an answer
opens where it belongs.

Release work still owed from v0.5.1: full race/restart/merge dogfooding, the
first signed/notarized macOS bundle (what ships today is ad-hoc signed), and
Windows/Linux validation.

The dependable-orchestration goals started in v0.6 carry into the v0.7 line: Missions as
outcomes, visible budget and capacity, capability-based worker routing,
automatic validation contracts, and broader durable Remote execution. Local persistent scheduling is already
implemented under Mission Control → Scheduled; do not describe it as parked.
Proactive suggestions and Remote scheduling remain future work.

The v0.6 durability boundary is shipped (slices 1–2 + Delegate dispatch, see
TODO.md): Rust owns `.klide/missions/<id>/mission.md`, `tasks/*.md`, and
append-only `events.jsonl`; TypeScript only compiles those documents/events
into `MissionState`. A Mission Task owns zero or more Run attempts and one
accepted attempt — Task id and Run id are never the same lifecycle object. The
detached Rust Harness writes validation back to the linked Mission after it
settles, and dependency readiness gates on an accepted attempt, never on
process exit. Approval freezes the worker kind, provider, model, and
diff-review policy into each task Markdown file. The Rust Mission supervisor
starts every unattempted ready task at once (a local model one per provider),
each headless in its own worktree, and re-enters after each validation;
rejected attempts park for explicit retry. That supervisor is the only
dispatcher: an operator's Run or retry (`mission_request_task`) is a request it
takes on its next pass, refused while that task has an attempt running or
awaiting review. The
tier-board only observes events and reattaches to operator pauses. After a process restart, Rust validates terminal orphan summaries and
marks ambiguous missing/non-terminal Runs `attempt_interrupted` without
replaying them. The Board/Graph switch reads and edits the same task Markdown
dependencies; Rust rejects dependency cycles at the write boundary
(`first_dependency_cycle`). Approved Delegate tasks dispatch as bounded
one-shot CLI commands behind the Delegate seam; exit moves the attempt to
explicit operator review, never auto-acceptance. In a Git project each attempt
runs in its own worktree forked from the Mission branch `klide/mission-<id>`;
acceptance first commits and fast-forwards that branch (or is refused, with
the reason, when it cannot), so the checkout is never written to and the
operator merges the Mission branch (`missions/isolation.rs`).

Durability itself is a module: `durable.rs` owns atomic replace and flushed
append-only writes, and both the Mission log and the run Transcript go through
it — a torn final line is tolerated and reported, interior corruption is an
error, never a silent skip (2026-08-04 review).

Still open from the v0.6 orchestration goals: budget/capacity controls in the dispatch path
(`budgetLedger.ts` / `capacityPlanner.ts` exist as models), capability-based
routing without hard-coded provider brands, automatic validation contracts,
and Remote machine transfer (native Remote conversations shipped in 0.7.0). Local scheduled Runs and
eligible background subscription conversations already have persistent hosts.

- Keep the Rust harness as the only durable agent loop. Do not reintroduce a frontend tool-dispatch loop.
- Treat Mission Control as the place to inspect runs and hand them off; delegate TUIs resume in AI panels.
- Treat Project Memory as the continuity surface. The older Context Lens/project-graph path is parked unless it feeds memory or summarization directly.
- Skills now load from four well-known locations (workspace `.agents/skills`, workspace `.klide/skills`, user `.agents/skills`, user `.claude/skills`), and the install + uninstall flow is wired through `install_skill` / `uninstall_skill` Rust commands. Provenance is grouped by `metadata.author` / GitHub repo owner into Workspace / Personal / Vercel / Matt Pocock / Anthropic / Other.
- "Save as skill" sparkle in the AI panel header (`detectAndGenerateSkill` in `src/components/ai/summarize.ts`) auto-generates a `SKILL.md` to `<workspace>/.klide/skills/<slug>/` when the model detects a reusable pattern.

### Agent coordination (one journal, two doors)

Runs address each other through a Rust-owned journal,
`.klide/coordination/events.jsonl` (`coordination.rs`): a Run registers with a
stable id (the conversation id), moves through a small state machine, sends
envelopes, and publishes one structured result. A snapshot is always a fold of
the journal; nothing in React is the source of truth. Another agent's words
never reach a conversation unreviewed — the receiving side's operator answers
an inline card, and the accept/decline is itself a journal event.

Two rules keep that gate honest, both enforced in the Rust core before an event
is appended. A new Run-authored reply must reverse the original route: if A
wrote to B, only B may use that Envelope's `replyTo` to answer A, so knowing an
id never lets a third Run enter the exchange or inherit its auto-accept.
Operator-authored mail has no Run address to reverse onto, so only its
recipient may answer it, and the trusted operator may answer on a Run's behalf.
A Run's reply is kind `answer`, one per envelope; a second is rejected and goes
as a new, reviewed message.
And what a send reports is read from the journal, never asserted: `send_receipt`
returns the Envelope's actual delivery state — including when an idempotent
retry appended nothing — and reports separately whether this call waited for and
received a reply. A wait that times out does not cancel, resend, or move the
message back to `queued`. Historical journals keep their older replay rules;
only new commands meet the stronger checks.

There are two doors onto that one journal, and no third. The five operations
themselves — list, send, wait, cancel, read_result — are each one function in
`coordination/ops.rs`, taking an actor the door already authenticated and
returning one structured result rendered as one text; `ops::tools()` is the
one schema source both doors list, and a test runs one scenario through both
doors and asserts identical journal effects and identical text. A door keeps
only two jobs: bind the actor, and wrap the reply in its transport. An
envelope is `delivered` when its text is about to be read — the turn boundary
marks everything accepted, a wait marks only what it hands back.

- **Harness Runs** call the native Tools `agent_list` / `agent_send` /
  `agent_wait` / `agent_cancel` / `agent_read_result` (`agent/tools.rs`); the
  actor is always `ctx.id`, and delivery happens at the turn boundary as a
  `user` turn placed before the operator's message. Every door (boundary,
  `agent_wait`, send receipts, the Delegate bridge) renders mail and observer
  completions through `agent/delivery.rs`: one preamble, each item fenced by a
  per-delivery random nonce a body cannot close. Every Mode is on the plane: Chat carries
  the coordination tools and nothing else (no files, shell, or memory), so any
  conversation with a Workspace can be addressed and can answer.
- **Delegate CLIs** (Claude Code, Codex, OpenCode) get the same five operations
  (`agent_cancel` included) as MCP tools from `klide mcp coordination` (`mcp_server.rs`) — the same binary
  as the app, started by the CLI as a stdio child, wired per session by the
  adapter (`Delegate::mcp_wiring`: `--mcp-config` file / `-c` overrides /
  `OPENCODE_CONFIG`). The MCP child owns nothing: it relays each call over
  loopback to `coordination_bridge.rs` in the app, which looks the PTY session
  up in a map filled at spawn to learn which Run id and Workspace the call acts
  as. No tool argument can name an actor or a journal path. The app token
  only proves a caller is some child of this app; each session also proves
  *which* child with its own secret, minted at wiring time into a 0600 file
  the child is told the path of (never the value — MCP configs and Codex's
  argv are readable), and checked against the sha256 the bridge keeps. The
  bridge is a separate listener from the status hook server because an
  `agent_wait` blocks for up to two minutes; an authenticated request gets its
  own thread, at most 64 at once, and nothing reads a body before the caller
  has proved its session.

Nothing durable holds a port. A Delegate PTY is hosted by the ptyd daemon and
outlives the app, so the child is told a *path* and a session id, never a URL:
it reads the live port and token from `coordination-endpoint.json` in the app
data dir on every call, and the bridge rebuilds a session it never bound from
that session's scrollback metadata (`BridgeHooks::resolve_session`), which
records the secret's hash, not the secret. The bridge starts at boot so the
endpoint file is fresh before a surviving CLI calls. A restart therefore keeps
a running CLI's agent tools working; a session that recorded an exit, whose
Run the journal has settled, or that was spawned before per-session secrets
is never recovered (the last is told to restart).

A Delegate registers as a `delegate` Run in `delegate_pty_spawn`, its status
hooks move its state, and PTY exit settles it. A Focus conversation on a
Delegate runs headless turns through the Harness instead of a PTY; the run
loop asks `RunSupervisor::delegate_mcp_wiring` for the same wiring each turn
(same `{convoId}:{provider}` session id, Harness owns the Run's state) and the
adapter's `chat_stream_invocation` applies it, so both surfaces act as one Run. Delivery to a Delegate is pull
(`agent_wait`), because Klide owns no turn boundary inside a foreign CLI;
waking an idle CLI when mail arrives (a Stop hook that blocks with the inbox as
its reason) is the next slice. Do not add a direct journal writer outside the
app process and its background host, and do not let an adapter trust a
caller-supplied actor. The one sanctioned second writer is `klide ptyd` running
a background subscription chat (`agent/daemon.rs`, docs/BACKGROUND_CONVERSATIONS.md):
it is the same binary, writes through the same cross-process lock, and hosts
the same Delegate door (its own bridge + `chat-coordination-endpoint.json`),
not a third one.

### Provider streaming (1 loop, 3 adapters)

```
trait StreamingProvider            // the seam
├── fn build_request() → reqwest
├── fn parse_line()     → one format
└── fn finalize_response() → AiChatResponse

stream_provider()                  // shared loop (one copy)
├── POST → status → buffer/line → parse → assemble

OllamaAdapter      (~60 lines)
OpenAiAdapter      (~80 lines)
AnthropicAdapter   (~95 lines)
```

New provider (e.g. LM Studio) = one adapter, not 120 lines of duplicated infrastructure.

### Prompt caching (one invariant)

Every request a Run sends must open with the exact bytes of the request before
it — provider caches match prefixes, and the first changed byte re-bills
everything after it. So: only the *first* message is the system prompt (keep it
frozen — per-turn context goes in the conversation), the loop's own messages
(TODO snapshots, nudges, skill instructions, goal verdicts) are appended and
recorded as `ContextInjected` so replay puts them back in place, history is
never rewritten except by a deliberate compaction (one batch, retained), and
tool calls are built by `run_core::wire_tool_call` on both the live and replay
paths. The Anthropic adapter places the breakpoints
(`adapters::anthropic_cache_breakpoints`: prefix on the hour, the conversation
on one lifetime — hour for a person's conversation, five minutes headless).
`each_request_opens_with_the_previous_one_byte_for_byte` and
`a_continuation_opens_with_the_prompt_the_last_turn_sent` guard it; usage's
`cacheReadTokens` is the live signal.

Turn-boundary deliveries also ride `ContextInjected`: the exact random fence
is saved once, with `beforeUser` when it preceded the operator's message.
`ObserverCompleted.contextRecorded` keeps the visible completion from replaying
a second raw copy; older transcripts default to the original raw replay.
Native Ollama selects structured replay too. Its adapter converts argument
strings to objects and tool result names to `tool_name`, leaving neutral
history untouched, and reads `prompt_eval_cached_count` when supplied.

Compaction is Rust's, for every Run (`agent/compaction.rs`): trim old tool
results first, then — still over — fold the turns before a turn boundary into
notes the model writes from the cached prompt, and rebuild the prompt through
replay. The `ContextCompacted` marker lands after the turns it keeps and says
how many (`kept`); `compaction::effective_events` is the one reading of it.
The panel only renders markers and offers `/compact` (same Rust path).

Retry, Edit and Delete end the past with a `ConversationRewound` event. The
panel keeps the removed messages' ids (`Conversation.rewind`) until a turn is
accepted; that turn's request carries them, and `run_host::admit` writes the
event under the Run's lease, on whichever host runs the turn. An id the
Transcript does not hold writes nothing. `agent/past.rs::standing` drops the
removed turns and any compaction written after them (its notes had read them),
and `effective_events`, search, peek and the phone read through it;
`src/agent/past.ts` is the panel's copy, held to it by `past.cases.json`. The
CLI sessions that read the removed turns are forgotten, on disk at admission and
in each process by the rewind count (`delegate::CliThread`), so the next turn
takes the cold start that carries the history.
The trigger reserves the actual schema estimate as well as reply space. A final
fit check after per-turn context delivery rejects a still-oversized native
request with `context_window_exceeded`; this remains a heuristic, not exact
provider tokenization. `clean_context` only rewrites results in the current
unsent tool batch, and replay repeats that cleanup at the same boundary.
New markers persist `contextTokens` for summary plus retained provider history,
so the gauge includes kept turns and value stubs on both live and replay paths.

### Provider registry (one row, published to the renderer)

Provider *facts* are declared once, on the `ProviderEntry` row in
`src-tauri/src/providers.rs`: id, label (+ short label), group
(`local` / `hosted` / `subscription`), wire, key env var + placeholder,
default model, presets, brand key, credits source, `is_local_server`,
`has_num_ctx`, and the run-loop quirks (`ProviderCaps` — structured replay,
minimal chat context, append-only TODO updates). Rust reads the row
everywhere it used to compare ids inline (`ProviderCaps::for_provider`,
`local_servers::is_local_server_provider`, `ai_provider_credits`, the
Anthropic dispatch key).

The row reaches TypeScript through one seam. `catalog()` is what the sync
command `ai_list_providers` returns, and the Rust test
`provider_catalog_mirror_is_current` writes the same rows into
`src/agent/providerCatalog.generated.ts` (regenerate with
`KLIDE_WRITE_MIRROR=1 cargo test provider_catalog_mirror_is_current`; the
test fails with that instruction when the file is stale). The mirror exists so
the picker has every row synchronously at first paint and so the `ProviderId`
union is *derived* from the row ids rather than kept beside them.
`src/agent/providerCatalog.ts` is the one TS door (`providerLabel`,
`providerGroup`, `providerDefaultModel`, `providerPresets`, `providerKeyEnv`,
`providerBrand`, `providerCaps`, …); `auto` and `custom:*` / `cli:*` are
answered explicitly, never with a builtin's value. Every TS table that used to
restate a fact — the picker catalog, the API-keys rows, the local-server rows,
the settings default model, the `num_ctx` check, the MLX/Ollama presets, the
two `mlx || ollama` chat-prompt branches — now reads the door.

**New provider = one row** in `PROVIDERS`, then regenerate the mirror. What a
new provider still touches beyond the row, honestly: its logo (hand-drawn in
`src/components/ai/icons.tsx`, keyed by the row's `brand`) and, for a new wire
shape, an adapter. A hosted row also gets a key placeholder and an env var on
the row itself — Settings reads them from there.

### Auto model routing

`auto` is a Provider id the picker can send, not a backend. Every run enters
`start_run` (`agent/mod.rs`), and that is where `agent/routing.rs` replaces it
with a concrete pair before anything downstream reads the provider — the
failure budget, the summary, `RunStarted`, the adapters. The rule is small and
deterministic: **gate** (key present, local server up, tool support when the
Mode calls tools, context window ≥ 2× prompt + 4k), then **rank** (starred
models nearest the task's rung cheapest-first, then each keyed Provider's
ladder model for that rung — `AutoLadder` on the registry row, light /
standard / strong, picked by Mode and prompt size in `rung_for` — and
installed Ollama models at light with the default first),
then **lock** — a continuation of an `auto` thread reuses the pair its
transcript recorded (`read_run_origin`) rather than routing again. The
renderer sends its stars on the request (`preferredModels`; they live in
localStorage), and a `RouteResolved` event after `RunStarted` records the
reason and every candidate ranked above the pick with why it lost. Delegate
CLIs are never candidates; Mission attempts never arrive as `auto` (approval
freezes a concrete pair). Not a classifier, not per-turn, no LLM call in
front of a message — see `docs/MODEL_ROUTING.md` for the reasoning and what's next.

### Provider gateway (opencodex)

A fourth wire would have been the wrong answer for reaching 40 more providers,
so Klide reaches them through a proxy instead. **opencodex** (`ocx`,
`npm install -g @bitkyc08/opencodex`) serves `/v1/chat/completions` and
`/v1/models` on `127.0.0.1:10100` in front of ~40 upstreams — API keys *or*
OAuth logins — which is exactly the shape `custom_providers.rs` already drives.
So the gateway is registered as **one self-hosted endpoint** (`custom:opencodex`,
no adapter, no token: the bearer is optional on loopback) and every surface —
Focus, Workbench, Mission Control, the full Rust tool loop — treats it as a
normal provider. Models are namespaced `provider/model` (`ollama/qwen3.5:9b`).

`gateway.rs` owns only the process: install check, start, stop, health. Two
deliberate behaviours: `ocx start` injects `openai_base_url` into
`$CODEX_HOME/config.toml`, so Klide runs `ocx restore` right after a successful
start — the Codex *delegate* must keep talking to OpenAI directly — and
`gateway_status` reads that config back rather than assuming. Stop goes through
`ocx stop`, never a bare kill, because the CLI is the only thing that unwinds
its own injection.

### Tool registry (Rust source of truth)

Each tool is defined once in `src-tauri/src/agent/tools.rs` as a `ToolEntry`:
```
ToolEntry { kind, schema, run_read, run_write_preview }
```

- `schemas_for_mode(mode)` filters the registry by kind
- `execute_read_only_tool()` and `execute_write_tool_preview()` dispatch through registry lookup
- Frontend fetches schemas via `invoke("ai_list_tools", { mode })` — no duplicate TS schemas

### Code intelligence (one protocol, the project's own tools)

Errors, hover, completion, go to definition, references, outline and formatting
in the editor come from language servers speaking
[LSP](https://microsoft.github.io/language-server-protocol/):

| Files | Server | Found where |
| --- | --- | --- |
| TypeScript / JavaScript, TypeScript 7+ | `tsc --lsp`, the project's own | nearest `node_modules/typescript`, run on the login shell's `node` |
| TypeScript / JavaScript, up to 6 | typescript-language-server, embedded and unpacked to `~/.klide/language-servers/`, driving the project's `tsserver` | same |
| Rust | `rust-analyzer` | login shell's PATH; started at the outermost `Cargo.toml` |

`lsp.rs` owns only the process and the framing. `src/lsp/client.ts` holds the
protocol, `src/lsp/editor.ts` the Monaco side. Three rules:

- **Trusted folders only.** Both servers run the project's code (its
  TypeScript, its build scripts), so `lsp_start` answers `untrusted` elsewhere.
- **A tab's Monaco model is named by its file** (`modelUri`). That name is the
  document's identity for the server, and it gives each tab its own undo
  history. Models without a tab are disposed.
- **One send in flight.** Async commands may overtake each other on the
  blocking pool; edits must arrive in the order typed.

A server starts with the first tab that needs it, stops five minutes after the
last one closes, and is restarted up to three times if it dies. One whose open
files nobody touches for 30 minutes stops too, because it keeps the whole
project in memory (rust-analyzer: about 2 GB on Klide). The status bar says
`paused`, the last errors stay, and touching the file starts it again. Without one,
TypeScript falls back to Monaco's single-file worker and the status bar says
`basic`, with the reason on hover. rust-analyzer checks into its own folder
under `target/`, so it never blocks a running `cargo` or `tauri dev`. Rename and
quick fixes are not offered yet: they edit files that have no open tab.

Kit reads the errors its own edits cause (`agent/edit_errors.rs`). When a Run
says it is done, the TypeScript and JavaScript files it edited, and up to 60
that import them, are checked with a private server; errors that were there
before the Run are subtracted. New ones go back to the model, twice at most,
then the Run ends and says what is left. The check needs a trusted folder, runs
in the command sandbox when that is on, gives up after 60 seconds, and never
fails a Run. Edits made by shell commands are not covered, nor is Rust.

### IPC patterns

| Direction | Mechanism | Used for |
|---|---|---|
| Frontend → Rust | `invoke()` | File ops, git, AI chat, agent commands |
| Rust → Frontend (request-scoped) | `Channel<T>` | AI token streaming, agent events |
| Rust → Frontend (global) | `emit()` / `listen()` | PTY data, delegate PTY data |

Covered command families go through typed wrappers in `src/ipc/` (git,
delegate PTY, AI providers) or a domain data layer — not raw `invoke` in
components. Rust drift tests (e.g. `every_git_command_has_a_frontend_wrapper`)
enforce wrapper coverage for the git family.

## Features shipped (through v0.6.5)

- [x] Activity bar — top zone (6 tools) with FLIP-animated indicator + bottom zone (Settings + Profile) with a dock-style dot and a hairline divider.
- [x] File explorer with tree view, git decorations, context menu, inline rename
- [x] Tabs with dirty indicator, unsaved-changes confirm, FLIP-animated 2px bottom accent bar
- [x] Monaco editor with syntax highlighting, Cmd+S, 7 themes
- [x] Status bar — file path, language, git branch, theme/terminal/layout toggles, dot separators
- [x] Terminal panel with real shell via Rust portable-pty
- [x] AI panel — streaming chat across Ollama, MLX, Anthropic, OpenAI, Mistral, xAI, DeepSeek, OpenRouter + self-hosted endpoints, 24 built-in tools, inline diff review + the foot-bar Goal-policy decider (review / auto-accept / full auto)
- [x] Agent mode — goal/plan modes, diff-reviewed edits, tool loop
- [x] Git panel — full-view Git Review workbench (staging + diffs)
- [x] Mission Control — aggregate agent run board (Claude Code, Codex, OpenCode, Oh My Pi, Klide) with handoff to AI panel
- [x] Project Memory — durable handoff notes in `.klide/memory/`, opened as a centered modal
- [x] AI-panel "Summarize" header action — writes a structured memory note from the current conversation
- [x] AI-panel "Save as skill" sparkle — auto-generates a `SKILL.md` for reusable patterns
- [x] Settings — keychain-backed keys, harness settings editor, stats panel
- [x] Skills — instruction bundles with tool allowlists, loaded from 4 filesystem locations, install/uninstall via `npx skills add`, provenance grouping
- [x] Profile modal — local IDE profile (avatar + identity + workspace), `⌘.`
- [x] Focus mode — chat-first fullscreen surface: project/thread rail, centered conversation, Git island, docked shell
- [x] Layout system — fixed presets + freeform grid builder
- [x] Command palette — Cmd+P files, Cmd+Shift+P commands (incl. `View: Open Profile`)
- [x] Find in files — Cmd+Shift+F, Rust-backed search
- [x] Checkpoint rollback — preview files changed since a turn and revert selected ones
- [x] Project todo list — Rust-backed store, agent tools to add/complete items
- [x] Agent coordination — one Rust-owned journal; native Tools for Harness runs and an embedded MCP server for Delegate CLIs; incoming mail is reviewed like a shell command
- [x] Documents — `write_spreadsheet` / `inspect_spreadsheet` produce a recalculated `.xlsx` through the normal review path; `.xlsx` and `.sheet.json` open in a built-in sheet surface
- [x] Auto model routing — `auto` resolved once in Rust at run start (gate, rank, lock) with the reasoning recorded on the run
- [x] Project Memory recall — native `memory_search` / `memory_read` over reviewed notes, with provenance
- [x] Provider gateway — opencodex registered as one self-hosted endpoint, ~40 upstreams behind it
- [x] Storage settings — a user-choosable runs folder, validated moves, cache accounting
- [x] Reasoning effort — levels read from the provider/CLI rather than assumed
- [x] Composer `/` command menu and ↑ / ↓ prompt history
- [x] Workers — `spawn_subagent` can hand a task to a Delegate CLI as a gated, isolated Run of its own; with `background: true` the parent gets the child's Run id back at once and the report is delivered when it settles
- [x] Connectors — the MCP servers Klide connects to, imported from the tools you already use; the Harness calls them (remote tools approval-gated per tool, including server-labelled reads) and GitHub connects in one click as the pinned account; hosted servers sign in through the browser (MCP OAuth), and Delegate CLIs get the same connectors through `klide mcp connectors`, under their own approval prompts
- [x] Visuals — an `html` or `svg` fence renders as a sanitized, themed picture in the conversation
- [x] Delegate CLI versions — each CLI's version on its Settings row, with its own updater beside it
- [x] Background shells — `run_command(background: true)` + `read_command_output` / `kill_command`, run-scoped, reaped at settle; a shell can wake the conversation on exit
- [x] Subagent watcher — the "Delegated to" row follows the child Run live; a failed child is a failed Tool result, dependent dispatches pin a source commit
- [x] Links and places — a URL in an answer opens in the browser under its name, a rooted path in Finder, a file of the open project in an editor tab
- [x] `klide://` links + Ask Kit — Raycast, Shortcuts, a terminal or the Services menu open a pre-filled conversation, a file at a line, or a project (installed app only on macOS)
- [x] CLI sessions both ways — "follow up this conversation in Klide", said to Claude Code / Codex / OpenCode / omp, resumes it in Klide (`klide://resume` + the `/klide` skill); "open the Claude Code conv about X", said to Kit, lists and opens it (`list_cli_sessions` / `open_cli_session`)
- [x] Design mode — on conversations about the interface, `/design`, ⌘⇧D or a result card's "Open in Design" slides the project's running app in from the right; edit an element live or pin a comment, and the review goes to Kit as one Work turn
- [x] Any agent, any intelligence — a Delegate (Claude Code / Codex / OpenCode / Hermes) runs on any API, local, self-hosted or Nous Portal source through a loopback bridge that translates wires per request and never hands the CLI the key; the conversation keeps the agent it began on and wears the model's mark; OMP / Amp / Cursor / Factory and subscription-on-subscription pairs are shown as needing an adapter, never swapped silently

## Reference

- Tauri 2 docs — <https://v2.tauri.app>
- Monaco React — <https://github.com/suren-atoyan/monaco-react>
- xterm.js — <https://xtermjs.org/docs/>
- Ollama API — <https://github.com/ollama/ollama/blob/main/docs/api.md>
- MLX LM server — <https://github.com/ml-explore/mlx-lm>
