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
**Run**. The tool tells the agent what Klide found running, and that it has not
seen the page.

Only a live request opens the pane; rereading an old conversation does not.
CLIs get the tool from Klide's per-session `klide` MCP server, so a CLI that
cached its tool list needs a new session, and a terminal outside Klide does not
have it.

### When an agent looks at the app

Ask “check how the settings page looks on a phone”. The agent calls
`preview_inspect`, and the pane asks you first. **Share** gives it a picture of
the page, its visible text, sizes and positions, and the errors since the page
loaded. **Without pictures** leaves the picture out. After that yes it can look
again without asking, until you click **Sharing** in the pane's bar, close the
preview, switch conversations, or the pane moves to another server. What it has
already seen stays in the conversation and has gone to its model.

It never gets the text typed in a field, a request or response body, a query
string, or anything marked `data-klide-private`. While a password, card or
marked private field is on screen there is no picture at all. The page has to be
visible: Klide's window not hidden behind another one, and nothing of Klide's on
top of the page. For Kit, a model that cannot read
images gets the measurements only. Page text can still hold private things, so
look at the page before you share it.

An error stays in the report until the page loads again, because one that went
quiet is not one that is fixed. Requests the app cancels itself are not errors.

### Before and after a change

Ask for “a baseline, then the new layout, then compare”. The agent calls
`preview_inspect` with `{"verification":"baseline"}` before it edits, and with
`{"verification":"compare"}` after. Klide lists what looks newly broken: the page
wider than its view, clipped text, elements outside the view, new errors. It also
gives the share of pixels that changed. Both views need the same page, size and
scroll. The result card shows the last comparison under **In the app**. "Nothing
new looks broken" is not "right": look at the two pictures.

After three checks in a row that still find something, the agent is told to stop
and report it. A clean check starts that count again.

### When an agent uses the app

`preview_act` does one thing: click, fill a field, scroll, open another page of
the same app, or change the size. The pane shows exactly what, and waits for
**Allow once** as long as you need. The question goes away if the run stops. If
the page changed in the meantime, nothing happens and the agent has to look
again. The next look after a click or a fill says what it changed; these never
count towards the three checks above, so a test can take as many steps as it
needs.

Your yes acts in your running app: it can submit a form or change real data. An
agent cannot act in Design mode, fill a password, card or secret field, or
follow a link out of the app.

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

Looking and acting: `src/components/design/InspectionSharing.tsx`,
`previewComparison.ts`, `src-tauri/src/agent/preview_inspect.rs` and
`src-tauri/src/preview_snapshot.rs`.

Implementation: `src/components/design/DesignMode.tsx`,
`src/components/design/designReview.ts`, `src/designNavigation.ts`,
`src-tauri/src/design_canvas.rs` and `src-tauri/src/design_agent.js`.
