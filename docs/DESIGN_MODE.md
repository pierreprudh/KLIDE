# App preview and Design mode

Press **⌘⇧B** to show the project's running app beside a local conversation.
While the app runs, a window button in the conversation's top right corner does
the same; with nothing running there is no button, and the shortcut offers to
start the app. The × at the end of the preview's tabs hides it. The preview
stands where the side panel does: with no room for both, the panel waits as its
marks and comes back when the preview closes.
The page works like in a browser: the address field follows it, **Fit** offers
desktop, tablet and phone sizes, and **⋯** opens it in your browser or stops
its server. Drag the pane's left edge to resize it (double-click to reset);
**Expand** gives it the conversation's place; press it again, Esc, or the
conversation's own tab to go back.

### Finding the app

On macOS, Klide looks for a server whose process runs in this project or
worktree, down to a package folder like `apps/web`. It must answer with a web
page, so an API, a debugger or an agent's own server is never taken for the
app. The app opens by itself, in a tab above its card like a conversation's,
named after its page. When the project runs more, such as Storybook or an admin,
each server gets a tab there. Every tab keeps its page and its own Design
review, and a closed tab stays closed; closing the last one hides the preview.
Servers Klide cannot tie to the project stay folded under **Other servers on
this Mac**. For anything else,
such as a container, type the address.

If nothing runs yet, or the server stops, the pane keeps looking and opens the
app as soon as it is back.

### Starting it

**Run** starts the project's dev script. macOS asks you to confirm the first
time for each project and command. Klide keeps one such server per folder:
closing the pane or changing conversation leaves it running, **Stop** ends it
for every conversation there, and quitting Klide stops it. A server you started
yourself is never touched. If it crashes, the pane shows its last lines.

Klide keeps the last three inactive pages alive, so coming back to a
conversation finds its page as you left it.

### When an agent shows you the app

Ask Kit, or a local Claude Code, Codex or other CLI conversation, to “show me
the app” or “preview the settings page”. The `preview_open` tool opens the pane
with `{}`, or on one page of the running project with
`{"url":"http://localhost:5173/settings"}`. An agent can never start the
server: if nothing runs, the pane says who asked and waits for you to press
**Run**. The tool tells the agent what Klide found running, and that it cannot
see the page.

Only a live request opens the pane; rereading an old conversation does not.
CLIs get the tool from Klide's per-session `klide` MCP server, so a CLI that
cached its tool list needs a new session, and a terminal outside Klide does not
have it.

## Design mode

Design mode lets you review a local web app beside the conversation changing it.
It is implemented on `main`; the released app you download may predate it.

## Use it

1. Open a Workspace and a conversation. Press **⌘⇧D**, or choose **View: Design Mode** in the command palette. A completed UI change can also offer **Open in Design** on its result card.
2. Connect to the project's local HTTP dev server. The canvas offers detected local servers; you can enter the address yourself. If the project has a supported dev command, the empty canvas offers to run it and shows its startup output.
3. Use **Select** to inspect an element and preview text, spacing, radius, typography or colour changes. Available page tokens appear in the inspector. **Comment** pins feedback on an element; **Use** lets you interact with the page.
4. Try Fit, Desktop (1440), Tablet (900) or Phone (390). Review the collected changes and comments, undo unwanted previews, then send the review to the conversation that opened Design mode.
5. Kit receives one Work turn describing the review. Source changes go through the conversation's usual execution and review policy. Inspect the resulting diff and reload or use the dev server's hot reload to check it.

Preview changes affect the framed page only. They do not save source files;
reloading a page is not a way to persist them. Closing the dock keeps its
unsent review while its owning panel remains mounted; it is not durable storage.

## Scope

The canvas proxies a loopback HTTP dev server, injects an element picker, and
relays page facts through messages carrying a per-canvas token. The proxy binds
to 127.0.0.1 and forwards WebSocket upgrades for hot reload. It is not a general
internet browser or a Remote machine preview. The iframe displays a web page,
not the native Tauri window; a browser preview alone does not verify native
window behaviour, keychain access or operating-system integrations.

The developer screenshot/canary and writer/reviewer experiment is documented
separately in [Design agent plan](DESIGN_AGENT_PLAN.md) and
[experiment instructions](../scripts/design-feedback/EXPERIMENT.md). Its pending
quality and native verification gates are not automatically satisfied by Design
mode. Open proxy hardening work is tracked in the
[safety follow-ups](../TODO.md#safety-review-follow-ups--2026-11-10).

Implementation: `src/components/design/DesignMode.tsx`,
`src/components/design/designReview.ts`, `src/designNavigation.ts`,
`src-tauri/src/design_canvas.rs` and `src-tauri/src/design_agent.js`.
