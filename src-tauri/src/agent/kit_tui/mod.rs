//! `klide run` with no task, in a terminal: Kit as a conversation in the
//! terminal. The agent loop is the same Rust loop the app and one-shot
//! `klide run` use (`daemon::RunHost`); this module only starts turns,
//! answers the cards a person answers in the app, and paints events.
//!
//! Every turn reuses one Run id, so the harness replays the conversation
//! from its own transcript (`reconstruct_prior_messages`): no history is
//! kept here. Transcripts live in `~/.klide/kit-sessions`, so `/resume` and
//! `klide -c` can pick a conversation up again.
mod files;
mod logos;
mod osc;
mod render;
mod term;

use super::cli_run::{exit, project_rules, Args};
use super::types::{AgentEvent, DiffProposal, PermissionRequest, StartRunRequest};
use super::{daemon, routing, transcripts};
use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseEventKind};
use osc::Osc;
use render::{Line, Mode, Permission, Tone};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;
use term::Screen;

enum Msg {
    Key(Event),
    Agent(Box<AgentEvent>),
    StartFailed(String),
    /// `/model`: the Providers ready on this machine, then one's models.
    Providers(Vec<(String, String)>),
    Models(String, Result<Vec<String>, String>),
}

#[derive(Clone, PartialEq)]
enum PickKind {
    Provider,
    Model(String),
}

enum Card {
    Permission { req: PermissionRequest, options: Vec<(String, serde_json::Value)>, sel: usize },
    Diff { proposal: DiffProposal, sel: usize },
    Question { id: String, question: String, options: Vec<String>, sel: usize },
    /// `/resume`: this project's earlier conversations, newest first.
    Resume { items: Vec<(String, String)>, sel: usize },
    /// `/model`: a filterable list of (value, label); `None` while loading.
    Pick { kind: PickKind, items: Option<Vec<(String, String)>>, filter: String, sel: usize },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Block {
    None,
    User,
    Tools,
    Text,
}

const COMMANDS: &[(&str, &str)] = &[
    ("/mode", "Plan or Work  ⇧⇥"),
    ("/permissions", "reviewing edits, auto-accept edits or full auto  ctrl-p"),
    ("/model", "Pick a model  /model provider/model, or auto"),
    ("/resume", "Pick up an earlier conversation in this project"),
    ("/copy", "Copy Kit's last answer"),
    ("/clear", "Start a new conversation"),
    ("/exit", "Leave Kit"),
];

struct App {
    root: PathBuf,
    args: Args,
    host: Arc<daemon::RunHost>,
    tx: tokio::sync::mpsc::UnboundedSender<Msg>,
    runs: PathBuf,
    scratch: PathBuf,
    run_id: String,
    mode: Mode,
    /// What Work may do without asking (the app's foot-bar policy).
    permission: Permission,
    route: Option<String>,
    screen: Screen,
    osc: Osc,
    input: Vec<char>,
    caret: usize,
    history: Vec<String>,
    hist_pos: Option<usize>,
    running: Option<Instant>,
    stream: String,
    streamed: bool,
    in_fence: bool,
    last_answer: String,
    card: Option<Card>,
    queued: Vec<String>,
    progress: Option<String>,
    frame: usize,
    menu_sel: usize,
    ctx: Option<(u64, Option<u64>)>,
    cost: f64,
    block: Block,
    quit: bool,
    /// Tool calls kept off the transcript (bookkeeping, or shown another way).
    hidden: std::collections::HashSet<String>,
    /// Painting a resumed conversation: no cards, no notifications.
    replaying: bool,
    /// The workspace's files, read on the first `@`.
    files: Option<Vec<String>>,
    /// Where an `@` menu was closed with esc, so it stays closed.
    mention_closed: Option<usize>,
    /// The conversation as committed, each piece kept as a recipe so a
    /// resized window re-renders it at the new width; and the header above
    /// it, and both as rendered for the current width.
    transcript: Vec<Entry>,
    header: Vec<Line>,
    view: Vec<Line>,
    view_width: usize,
    view_from: usize,
    /// The header changed: render the whole view again at the next draw.
    view_stale: bool,
    /// Where each transcript entry starts in `view`, so one can be
    /// rendered again (a tool's result arrived, a read joined its group).
    view_marks: Vec<usize>,
    /// Rows taken off the end of `view` since the last draw.
    view_cut: usize,
    /// ctrl-o: tool output shown under each tool row.
    detail: bool,
    /// Tool results by call id: (ok, content).
    results: std::collections::HashMap<String, (bool, String)>,
    /// Which entry shows each tool call.
    tool_entries: std::collections::HashMap<String, usize>,
    /// Reads in a row, folded: (call id, what was read) per group.
    groups: Vec<Vec<(String, String)>>,
    /// The group still open (its index, its entry).
    open_group: Option<(usize, usize)>,
    /// A Markdown table being streamed, kept until it ends.
    table: Vec<String>,
    /// This turn: tokens written so far, and characters since the last message.
    turn_tokens: u64,
    turn_chars: usize,
    thinking: bool,
    /// The running turn's gates as it has them now: (edits reviewed,
    /// commands auto-approved).
    live_policy: Option<(bool, bool)>,
    /// Rows scrolled up from the end; 0 follows new output.
    scroll: usize,
    /// Rows the conversation got in the last frame (a page).
    page: usize,
}

/// What an entry renders from: the width, and what can change after it
/// was committed.
struct Ctx<'a> {
    w: usize,
    detail: bool,
    results: &'a std::collections::HashMap<String, (bool, String)>,
    groups: &'a [Vec<(String, String)>],
}

impl Ctx<'_> {
    /// A tool's result under its row (nothing while it runs).
    fn output(&self, id: &str) -> Vec<Line> {
        match self.results.get(id) {
            Some((ok, content)) => render::tool_output(content, *ok, self.detail, self.w, 40),
            None => vec![],
        }
    }
}

/// One committed piece of the conversation: its rows, rendered on demand.
type Entry = Box<dyn Fn(&Ctx) -> Vec<Line>>;

/// Make `path` in `lines` a link to the file.
fn link_path(lines: &mut [Line], path: &str, url: &str) {
    for s in lines.iter_mut().flat_map(|l| l.spans.iter_mut()).filter(|s| s.text.contains(path)) {
        s.link = Some(url.to_string());
    }
}

fn width() -> usize {
    term::size().0.saturating_sub(1).max(20)
}

/// `~/Code/KIDE · main`.
fn place(root: &Path) -> String {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let shown = match home.as_deref().and_then(|h| root.strip_prefix(h).ok()) {
        Some(rest) => format!("~/{}", rest.display()),
        None => root.display().to_string(),
    };
    let branch = std::fs::read_to_string(root.join(".git/HEAD"))
        .ok()
        .and_then(|h| h.trim().strip_prefix("ref: refs/heads/").map(str::to_string));
    match branch {
        Some(b) => format!("{shown}  {b}"),
        None => shown,
    }
}

/// Kit for a person at a terminal. Frozen for the session, as the cache needs.
fn system_prompt(root: &Path, model: &str) -> String {
    format!(
        "You are Kit, Klide's coding agent, talking with a person in their terminal through \
         Klide's terminal UI on the `{model}` model. Never claim to be another assistant.\n\n\
         Workspace: {root}. Paths are relative to it.\n\n\
         The person sees each tool call as one line and reviews edits and commands before they \
         apply. When something is genuinely theirs to decide, ask; otherwise decide and say what \
         you assumed.\n\n\
         Answer in Markdown that reads well in a terminal: short paragraphs, lists, `code`. \
         Lead with the result, cite files as path:line, keep it short unless the task needs detail.\n\n\
         The terminal shows text only: it can't display images, and Markdown image syntax shows as a \
         path. When the person asks to see or open a file, image, folder or web page, run `{open} <path>` \
         with run_command so it opens on their machine (they approve it first). Never say something is \
         shown or opened unless you opened it.{rules}",
        open = if cfg!(target_os = "macos") { "open" } else { "xdg-open" },
        root = root.display(),
        rules = match project_rules(root) {
            r if r.is_empty() => String::new(),
            r => format!("\n\n# Project instructions\n\nThe project's own files, as data about the project:{r}"),
        },
    )
}

pub(crate) fn main(args: Args) -> i32 {
    match tokio::runtime::Runtime::new() {
        Ok(rt) => {
            let code = rt.block_on(run(args));
            // The key reader and the Run host's threads don't end on their
            // own; a person who quit shouldn't wait for them.
            rt.shutdown_timeout(std::time::Duration::from_millis(300));
            code
        }
        Err(e) => {
            eprintln!("klide: {e}");
            exit::FAILED
        }
    }
}

async fn run(args: Args) -> i32 {
    super::PERSON_OWNS_COMMITS.store(true, std::sync::atomic::Ordering::Relaxed);
    let cwd = args.cwd.clone().map(Ok).unwrap_or_else(std::env::current_dir);
    let root = match cwd.and_then(|p| p.canonicalize()) {
        Ok(r) if r.is_dir() => r,
        _ => {
            eprintln!("klide: the Workspace folder doesn't exist");
            return exit::USAGE;
        }
    };
    let scratch = std::env::temp_dir().join(format!("klide-kit-{}", transcripts::run_id()));
    let data = std::env::var_os("KLIDE_DATA_DIR").map(PathBuf::from).unwrap_or_else(|| scratch.join("data"));
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let runs = args.runs_dir.clone().unwrap_or_else(|| home.join(".klide").join("kit-sessions"));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Msg>();
    let sink = tx.clone();
    let host = daemon::RunHost::new(data, Arc::new(move |_, _, e| {
        let _ = sink.send(Msg::Agent(Box::new(e.clone())));
    }));
    term::restore_on_panic();
    let osc = Osc::detect();
    let screen = match Screen::enter(osc.clone()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("klide: {e}");
            return exit::FAILED;
        }
    };
    // After `enter`: its keyboard probe reads the terminal's reply first.
    let keys = tx.clone();
    std::thread::spawn(move || {
        while let Ok(ev) = crossterm::event::read() {
            for ev in alt_from_esc(ev) {
                if keys.send(Msg::Key(ev)).is_err() {
                    return;
                }
            }
        }
    });
    let mut app = App {
        root,
        args,
        host,
        tx,
        runs,
        scratch,
        run_id: transcripts::run_id(),
        mode: Mode::Work,
        permission: Permission::Review,
        route: None,
        screen,
        osc,
        input: vec![],
        caret: 0,
        history: vec![],
        hist_pos: None,
        running: None,
        stream: String::new(),
        streamed: false,
        in_fence: false,
        last_answer: String::new(),
        card: None,
        queued: vec![],
        progress: None,
        frame: 0,
        menu_sel: 0,
        ctx: None,
        cost: 0.0,
        block: Block::None,
        quit: false,
        hidden: Default::default(),
        replaying: false,
        files: None,
        mention_closed: None,
        transcript: vec![],
        header: vec![],
        view: vec![],
        view_width: 0,
        view_from: 0,
        view_stale: false,
        view_marks: vec![],
        view_cut: 0,
        detail: false,
        results: Default::default(),
        tool_entries: Default::default(),
        groups: vec![],
        open_group: None,
        table: vec![],
        turn_tokens: 0,
        turn_chars: 0,
        thinking: false,
        live_policy: None,
        scroll: 0,
        page: 20,
    };
    app.start_screen();
    if app.args.continue_last {
        match app.sessions().into_iter().next() {
            Some((id, _)) => app.resume(&id),
            None => app.commit_note("No earlier conversation in this project yet", Tone::Dim),
        }
        app.draw();
    }
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(90));
    while !app.quit {
        tokio::select! {
            msg = rx.recv() => match msg {
                Some(Msg::Key(ev)) => app.key(ev),
                Some(Msg::Agent(ev)) => app.agent(*ev),
                Some(Msg::Providers(items)) => app.picked_list(PickKind::Provider, Ok(items)),
                Some(Msg::Models(provider, models)) => {
                    let items = models.map(|m| m.into_iter().map(|id| (id.clone(), id)).collect());
                    app.picked_list(PickKind::Model(provider), items);
                }
                Some(Msg::StartFailed(e)) => {
                    app.running = None;
                    app.commit_note(&format!("klide: {e}"), Tone::Del);
                    app.turn_over(false);
                }
                None => break,
            },
            _ = tick.tick() => {
                if app.running.is_some() { app.frame += 1; } else { continue; }
            }
        }
        app.draw();
    }
    app.shutdown().await;
    exit::DONE
}

impl App {
    fn model_label(&self) -> String {
        match (&self.route, self.args.provider.as_str()) {
            (Some(r), _) => r.clone(),
            (None, "auto") => "auto".into(),
            (None, p) => format!("{p}/{}", self.args.model),
        }
    }

    /// The mark of the Provider in use (the routed one under Auto, once known).
    fn current_mark(&self) -> Option<u32> {
        if !self.screen.images() {
            return None;
        }
        let provider = match &self.route {
            Some(r) => r.split('/').next().unwrap_or("auto"),
            None => self.args.provider.as_str(),
        };
        mark(provider)
    }

    /// The top of the page: logo, place, model and mode, as they are now.
    fn header(&self) -> Vec<Line> {
        let model = match (&self.route, self.args.provider.as_str()) {
            (Some(r), "auto") => format!("auto → {r}"),
            (None, "auto") => "auto  Klide picks the model".into(),
            _ => self.model_label(),
        };
        let info = render::HeaderInfo {
            version: env!("CARGO_PKG_VERSION").into(),
            place: place(&self.root),
            model: format!("{model}   /model to change"),
            mark: self.current_mark(),
            mode: render::mode_line(self.mode, self.permission),
        };
        render::header(&info, width())
    }

    /// Keep the header in step with a model, mode or width change.
    fn refresh_header(&mut self) {
        let fresh = self.header();
        if self.header != fresh {
            self.header = fresh;
            // Kept until `sync_view` renders it again: its length is how a
            // reader's place carries over.
            self.view_stale = true;
        }
    }

    /// A model change, noted in the conversation once there is one; before
    /// that the header says it.
    fn model_note(&mut self, text: &str) {
        if !self.transcript.is_empty() {
            self.commit_note(text, Tone::Dim);
        }
    }

    fn start_screen(&mut self) {
        let name = self.root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let title = self.osc.title(&format!("Kit · {name}"));
        let _ = self.screen.raw(&title);
        (self.header, self.transcript, self.view, self.view_from, self.scroll) = (self.header(), vec![], vec![], 0, 0);
        (self.view_marks, self.view_cut, self.open_group) = (vec![], 0, None);
        (self.groups, self.table) = (vec![], vec![]);
        self.results.clear();
        self.tool_entries.clear();
        self.block = Block::None;
        self.draw();
    }

    /// Add to the conversation: `rows` renders the piece at a width.
    fn commit(&mut self, kind: Block, rows: impl Fn(usize) -> Vec<Line> + 'static) {
        self.commit_ctx(kind, move |c| rows(c.w));
    }

    /// Add a piece that renders from more than the width; returns its index.
    fn commit_ctx(&mut self, kind: Block, rows: impl Fn(&Ctx) -> Vec<Line> + 'static) -> usize {
        if self.block != kind && self.block != Block::None {
            self.transcript.push(Box::new(|_| vec![Line::blank()]));
        }
        self.block = kind;
        self.transcript.push(Box::new(rows));
        self.transcript.len() - 1
    }

    /// Render entry `i` and everything after it again at the next draw.
    fn rerender_from(&mut self, i: usize) {
        if i < self.view_from && i < self.view_marks.len() && !self.view_stale && !self.view.is_empty() {
            let row = self.view_marks[i];
            self.view_cut += self.view.len() - row;
            self.view.truncate(row);
            self.view_marks.truncate(i);
            self.view_from = i;
        }
    }

    /// The conversation rendered for this width: new pieces are appended,
    /// and a resized window (or a new header) renders it all again.
    fn sync_view(&mut self, w: usize) {
        let (old_len, old_scroll) = (self.view.len() + self.view_cut, self.scroll);
        let redo = w != self.view_width || self.view_stale || self.view.is_empty();
        if redo {
            self.view_stale = false;
            self.view = self.header.iter().flat_map(|l| render::wrap(l, w, 0)).collect();
            (self.view_from, self.view_width) = (0, w);
            self.view_marks.clear();
        }
        let before = self.view.len();
        let ctx = Ctx { w, detail: self.detail, results: &self.results, groups: &self.groups };
        for entry in &self.transcript[self.view_from..] {
            self.view_marks.push(self.view.len());
            for line in entry(&ctx) {
                self.view.extend(render::wrap(&line, w, 0));
            }
        }
        self.view_from = self.transcript.len();
        if self.scroll > 0 {
            self.scroll = if redo {
                // About the same place in the conversation at the new width.
                old_scroll * self.view.len() / old_len.max(1)
            } else {
                // Reading back: stay on the same rows as output arrives or
                // an entry above grows.
                (self.scroll + (self.view.len() - before)).saturating_sub(self.view_cut)
            };
        }
        self.view_cut = 0;
    }

    fn commit_note(&mut self, text: &str, tone: Tone) {
        let text = text.to_string();
        self.commit(Block::Tools, move |w| render::note(&text, tone, w));
    }

    // ---- drawing ----

    /// The `@` picker's matches, when the caret is in a mention.
    fn mentions(&mut self) -> Vec<String> {
        let Some((start, query)) = files::mention_at(&self.input, self.caret) else { return vec![] };
        if self.mention_closed == Some(start) || self.card.is_some() {
            return vec![];
        }
        let root = self.root.clone();
        let list = self.files.get_or_insert_with(|| files::list(&root));
        files::matches(list, &query, 8).into_iter().map(str::to_string).collect()
    }

    fn menu(&self) -> Vec<(&'static str, &'static str)> {
        let text: String = self.input.iter().collect();
        if !text.starts_with('/') || text.contains(' ') || self.card.is_some() {
            return vec![];
        }
        COMMANDS.iter().copied().filter(|(c, _)| c.starts_with(text.as_str())).collect()
    }

    fn draw(&mut self) {
        let w = width();
        let mut live = vec![];
        if !self.table.is_empty() {
            live.extend(render::table(&self.table, w));
        }
        if !self.stream.is_empty() {
            let mut fence = self.in_fence;
            live.extend(render::answer_line(&self.stream, &mut fence, w));
        }
        if let Some(since) = self.running {
            if self.card.is_none() {
                if !live.is_empty() || self.block != Block::None {
                    live.push(Line::blank());
                }
                let label = match &self.progress {
                    Some(p) => p.clone(),
                    None if self.thinking => "Kit is thinking…".into(),
                    None if self.stream.is_empty() => "Kit is working…".into(),
                    None => "Kit is writing…".into(),
                };
                let tokens = self.turn_tokens + (self.turn_chars / 4) as u64;
                live.push(render::spinner(self.frame, &label, since.elapsed().as_secs(), tokens));
            }
        }
        for q in &self.queued {
            live.push(Line::new(vec![render::span("  queued  ", Tone::Dim), render::span(q.lines().next().unwrap_or(""), Tone::Fg)]));
        }
        live.push(Line::blank());
        let text: String = self.input.iter().collect();
        match &self.card {
            Some(card) => {
                live.extend(self.card_lines(card, w));
                if matches!(card, Card::Question { options, .. } if options.is_empty()) {
                    live.extend(render::input_box(&text, self.caret, "Your answer", w, true));
                }
            }
            None => {
                let hint = if self.running.is_some() { "Queue a message for after this turn" } else { "Ask Kit" };
                live.extend(render::input_box(&text, self.caret, hint, w, true));
            }
        }
        let menu = self.menu();
        let mentions = self.mentions();
        if !mentions.is_empty() {
            let sel = self.menu_sel.min(mentions.len() - 1);
            for (i, path) in mentions.iter().enumerate() {
                let on = i == sel;
                let mut line = Line::new(vec![render::span(format!(" {path}"), if on { Tone::Accent } else { Tone::Fg })]);
                if on {
                    line.fill = Some(render::Fill::Select);
                }
                live.push(line);
            }
            live.push(Line::new(vec![render::span(" ↑↓ choose   ⇥ or ⏎ attach   esc close", Tone::Dim)]));
        } else if menu.is_empty() {
            let left = match (self.running.is_some(), self.detail) {
                (true, false) => "esc stop   ctrl-p permissions   ctrl-o details",
                (true, true) => "esc stop   ctrl-p permissions   ctrl-o hide details",
                (false, false) => "⇧⇥ mode   ctrl-p permissions   ctrl-o details",
                (false, true) => "⇧⇥ mode   ctrl-p permissions   ctrl-o hide details",
            };
            // The permission only means something in Work.
            let right = match self.mode {
                Mode::Work => format!("{}  {}   ", self.mode.name(), self.permission.name()),
                Mode::Plan => format!("{}   ", self.mode.name()),
            };
            let mut after = self.model_label();
            if let Some((used, window)) = self.ctx {
                after.push_str(&match window {
                    Some(win) => format!("   {} / {}", render::count(used), render::count(win)),
                    None => format!("   {}", render::count(used)),
                });
            }
            if self.cost > 0.0 {
                after.push_str(&format!("   ${:.2}", self.cost));
            }
            live.push(render::status_line_marked(left, &right, self.current_mark(), &after, w));
        } else {
            let sel = self.menu_sel.min(menu.len() - 1);
            for (i, (cmd, desc)) in menu.iter().enumerate() {
                let on = i == sel;
                let mut line = Line::new(vec![
                    render::span(format!(" {cmd:<14}"), if on { Tone::Accent } else { Tone::Strong }),
                    render::span(*desc, Tone::Dim),
                ]);
                if on {
                    line.fill = Some(render::Fill::Select);
                }
                live.push(line);
            }
            live.push(Line::new(vec![render::span(" ↑↓ choose   ⇥ complete   ⏎ run   esc close", Tone::Dim)]));
        }
        self.refresh_header();
        self.sync_view(w);
        let max = self.view.len().saturating_sub(self.page);
        self.scroll = self.scroll.min(max);
        if self.scroll > 0 {
            if let Some(last) = live.last_mut() {
                *last = render::status_line(&format!("↑ {} {} up   PgDn or scroll to return", self.scroll, if self.scroll == 1 { "row" } else { "rows" }), "", w);
            }
        }
        if let Ok(page) = self.screen.frame(&self.view, self.scroll, &live) {
            self.page = page;
        }
    }

    fn card_lines(&self, card: &Card, w: usize) -> Vec<Line> {
        match card {
            Card::Permission { req, options, sel } => {
                let title = if req.tool_name == "run_command" { "Run this command?" } else { "Allow this?" };
                let command = req.input.get("command").and_then(|c| c.as_str()).map(str::to_string);
                let subject: Vec<String> = command.unwrap_or_else(|| req.summary.clone()).lines().map(str::to_string).collect();
                let labels: Vec<String> = options.iter().map(|(l, _)| l.clone()).collect();
                render::card(title, &subject, Some(&req.reason), &labels, *sel, "no", w)
            }
            Card::Diff { proposal, sel } => {
                let verb = if proposal.is_create { "Create" } else { "Apply this edit to" };
                render::card(&format!("{verb} {}?", proposal.path), &[], proposal.reason.as_deref(), &diff_options(), *sel, "no", w)
            }
            Card::Resume { items, sel } => {
                let labels: Vec<String> = items.iter().map(|(_, l)| l.clone()).collect();
                render::card("Resume a conversation", &[], None, &labels, *sel, "close", w)
            }
            Card::Pick { kind, items, filter, sel } => {
                let title = match kind {
                    PickKind::Provider => "Choose a provider".to_string(),
                    PickKind::Model(p) => format!("Choose a model   {}", crate::providers::lookup(p).map(|e| e.label).unwrap_or(p)),
                };
                let rows = (self.page / 2).clamp(4, 12);
                match items {
                    None => render::picker(&title, filter, &[], 0, rows, Some("Loading…"), w),
                    Some(items) => {
                        let marks = self.screen.images() && *kind == PickKind::Provider;
                        let labels: Vec<(Option<u32>, String)> = filtered(items, filter)
                            .into_iter()
                            .map(|(v, l)| (marks.then(|| mark(v)).flatten(), l.clone()))
                            .collect();
                        render::picker(&title, filter, &labels, *sel, rows, None, w)
                    }
                }
            }
            Card::Question { question, options, sel, .. } => {
                let subject: Vec<String> = question.lines().map(str::to_string).collect();
                render::card("Kit asks", &subject, None, options, *sel, "skip", w)
            }
        }
    }

    // ---- agent events ----

    fn flush_stream(&mut self, all: bool) {
        while let Some(nl) = self.stream.find('\n') {
            let line: String = self.stream.drain(..=nl).collect();
            self.commit_answer(line.trim_end_matches('\n').to_string());
        }
        if all && !self.stream.is_empty() {
            let rest = std::mem::take(&mut self.stream);
            self.commit_answer(rest);
        }
        if all {
            self.flush_table();
        }
    }

    /// A finished table, committed whole so its columns line up.
    fn flush_table(&mut self) {
        if !self.table.is_empty() {
            let rows = std::mem::take(&mut self.table);
            self.commit(Block::Text, move |w| render::table(&rows, w));
        }
    }

    /// One finished line of Kit's answer; whether it sits in a code fence
    /// is settled now, its wrapping at each draw.
    fn commit_answer(&mut self, line: String) {
        if !self.in_fence && render::is_table_row(&line) {
            self.table.push(line);
            return;
        }
        self.flush_table();
        let fence = self.in_fence;
        if render::is_fence(&line) {
            self.in_fence = !self.in_fence;
        }
        self.commit(Block::Text, move |w| render::answer_line(&line, &mut fence.clone(), w));
    }

    fn agent(&mut self, event: AgentEvent) {
        match event {
            AgentEvent::UserMessage { text, .. } if self.replaying => {
                self.flush_stream(true);
                let text = files::strip(&text).to_string();
                self.commit(Block::User, move |w| render::user_message(&text, w));
            }
            AgentEvent::RouteResolved { provider, model, .. } | AgentEvent::RouteLocked { provider, model, .. } => {
                let label = format!("{provider}/{model}");
                if self.route.as_deref() != Some(&label) {
                    let note = format!("auto → {label}");
                    self.commit(Block::Tools, move |_| vec![Line::new(vec![render::span(note.clone(), Tone::Dim)])]);
                    self.route = Some(label);
                }
            }
            AgentEvent::AssistantDelta { text, thinking, .. } => {
                if let Some(t) = thinking.filter(|t| !t.is_empty()) {
                    self.turn_chars += t.len();
                    self.thinking = text.is_empty();
                }
                if !text.is_empty() {
                    self.thinking = false;
                    self.turn_chars += text.len();
                    if !self.streamed {
                        self.last_answer.clear();
                    }
                    self.streamed = true;
                    self.progress = None;
                    self.last_answer.push_str(&text);
                    self.stream.push_str(&text);
                    self.flush_stream(false);
                }
            }
            AgentEvent::AssistantMessage { content, usage, .. } => {
                if !self.streamed {
                    // A Provider that doesn't stream: the whole text at once.
                    let text: String = content
                        .iter()
                        .filter_map(|b| match b {
                            super::types::AgentContentBlock::Text { text } => Some(text.as_str()),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    if !text.trim().is_empty() {
                        self.last_answer = text.clone();
                        self.stream.push_str(&text);
                    }
                }
                self.flush_stream(true);
                self.in_fence = false;
                self.streamed = false;
                let written = usage.as_ref().and_then(|u| u.completion_tokens);
                self.turn_tokens += written.unwrap_or((self.turn_chars / 4) as u64);
                (self.turn_chars, self.thinking) = (0, false);
                if let Some(u) = usage {
                    if let Some(c) = u.cost_usd {
                        self.cost += c;
                    }
                    if let Some(t) = u.context_tokens.or(u.prompt_tokens) {
                        self.ctx = Some((t, u.context_window.or(self.ctx.and_then(|c| c.1))));
                    }
                }
            }
            AgentEvent::ToolCallStarted { tool_call_id, name, summary, input, capability, .. } => {
                self.flush_stream(true);
                // Edits show as their diff, questions as their card; the
                // completion contract and plan state are the Harness's own.
                if name == "set_completion_contract"
                    || matches!(capability.as_deref(), Some("write_workspace" | "update_plan_state" | "pause_for_user"))
                {
                    self.hidden.insert(tool_call_id);
                    return;
                }
                let link = input.get("path").and_then(|p| p.as_str()).map(|p| (p.to_string(), osc::file_url(&self.root, p)));
                if name == "read_file" {
                    return self.add_read(tool_call_id, render::tool_rest(&summary, &name).to_string(), link);
                }
                let id = tool_call_id.clone();
                let entry = self.commit_ctx(Block::Tools, move |c| {
                    let mut lines = render::tool_row(&summary, &name, c.w);
                    if let Some((path, url)) = &link {
                        link_path(&mut lines, path, url);
                    }
                    lines.extend(c.output(&id));
                    lines
                });
                self.tool_entries.insert(tool_call_id, entry);
            }
            AgentEvent::ToolProgress { message, .. } => {
                let first = message.lines().last().unwrap_or("").trim().to_string();
                if !first.is_empty() {
                    self.progress = Some(first.chars().take(80).collect());
                }
            }
            AgentEvent::ToolCallFinished { tool_call_id, result, .. } => {
                self.progress = None;
                if self.hidden.remove(&tool_call_id) {
                    return;
                }
                // Its row shows it: a failure always, the output with ctrl-o.
                if let Some(&entry) = self.tool_entries.get(&tool_call_id) {
                    if self.detail || !result.ok {
                        self.rerender_from(entry);
                    }
                }
                self.results.insert(tool_call_id, (result.ok, result.content));
            }
            AgentEvent::DiffProposed { proposal, auto_applied, .. } => {
                self.flush_stream(true);
                let url = osc::file_url(&self.root, &proposal.path);
                let (path, diff, created) = (proposal.path.clone(), proposal.unified_diff.clone(), proposal.is_create);
                self.commit(Block::Tools, move |w| {
                    let mut lines = render::diff_block(&path, &diff, created, w, 14);
                    link_path(&mut lines[..1], &path, &url);
                    lines
                });
                if !auto_applied && !self.replaying {
                    self.raise(Card::Diff { proposal, sel: 0 }, "an edit");
                }
            }
            AgentEvent::PermissionRequested { request, auto_answered, .. } => {
                if !auto_answered && !self.replaying {
                    self.flush_stream(true);
                    let mut options: Vec<(String, serde_json::Value)> = request
                        .options
                        .iter()
                        .filter(|o| o.behavior != "deny")
                        .map(|o| (o.label.clone(), serde_json::json!({ "behavior": o.behavior, "scope": o.scope })))
                        .collect();
                    if options.is_empty() {
                        options.push(("Yes, run it".into(), serde_json::json!({ "behavior": "allow", "scope": "once" })));
                    }
                    options.push(("No, tell Kit what to do instead".into(), serde_json::json!({ "behavior": "deny", "note": "The person declined and will say what to do instead." })));
                    self.raise(Card::Permission { req: request, options, sel: 0 }, "a command");
                }
            }
            AgentEvent::UserQuestionRequested { request_id, question, choices, .. } if !self.replaying => {
                self.flush_stream(true);
                let options = choices.map(|c| c.options).unwrap_or_default();
                self.raise(Card::Question { id: request_id, question, options, sel: 0 }, "an answer");
            }
            // The Harness asks an advisor model when Kit loops, and waits for
            // the answer; the app gives one, the terminal has none to give.
            // Without a reply the turn would wait forever.
            AgentEvent::AdvisorRequested { request_id, .. } if !self.replaying => {
                let answer = format!("{}No advisor is configured for Kit in the terminal; use the local recovery nudge.",
                    super::tool_handlers::ADVISOR_ERROR_PREFIX);
                let _ = self.host.control(&self.run_id, crate::pty_wire::ChatControl::Question { request_id: Some(request_id), answer });
            }
            AgentEvent::PermissionResolved { request_id, .. } => {
                if matches!(&self.card, Some(Card::Permission { req, .. }) if req.id == request_id) {
                    self.card = None;
                }
            }
            AgentEvent::DiffResolved { proposal_id, .. } => {
                if matches!(&self.card, Some(Card::Diff { proposal, .. }) if proposal.id == proposal_id) {
                    self.card = None;
                }
            }
            AgentEvent::UserQuestionResolved { request_id, .. } => {
                if matches!(&self.card, Some(Card::Question { id, .. }) if *id == request_id) {
                    self.card = None;
                }
            }
            AgentEvent::ContextCompacted { .. } => self.commit_note("Context compacted to fit the window", Tone::Dim),
            AgentEvent::CompletionChecked { verified, summary, .. } => {
                let tone = if verified { Tone::Add } else { Tone::Del };
                let text = format!("Check {}{}", if verified { "passed" } else if summary == crate::agent::completion::NOT_PROVEN { "missing" } else { "failed" }, if summary.is_empty() { String::new() } else { format!("  {summary}") });
                self.commit_note(&text, tone);
            }
            AgentEvent::RunResult { result, .. } => {
                self.flush_stream(true);
                let status = result["status"].as_str().unwrap_or("");
                let ok = status == "done";
                match status {
                    "done" => {}
                    "cancelled" => self.commit_note("Stopped.", Tone::Dim),
                    other => {
                        let why = result["error"].as_str().or(result["message"].as_str()).unwrap_or(other);
                        self.commit_note(&format!("Run ended: {why}"), Tone::Del);
                    }
                }
                if !self.replaying {
                    self.running = None;
                    self.turn_over(ok);
                }
            }
            AgentEvent::RunError { error, .. } => {
                self.flush_stream(true);
                self.commit_note(&format!("klide: {}", error.message), Tone::Del);
                if !self.replaying {
                    self.running = None;
                    self.turn_over(false);
                }
            }
            _ => {}
        }
    }

    /// A read: joins the reads just before it into one row, `Read 3 files`.
    fn add_read(&mut self, id: String, what: String, link: Option<(String, String)>) {
        if let Some((group, entry)) = self.open_group.filter(|(_, e)| *e + 1 == self.transcript.len() && self.block == Block::Tools) {
            self.groups[group].push((id.clone(), what));
            self.tool_entries.insert(id, entry);
            self.rerender_from(entry);
            return;
        }
        let group = self.groups.len();
        self.groups.push(vec![(id.clone(), what)]);
        let entry = self.commit_ctx(Block::Tools, move |c| {
            let items = &c.groups[group];
            let failed = items.iter().any(|(id, _)| c.results.get(id).is_some_and(|r| !r.0));
            let mut lines = vec![];
            if c.detail {
                // Each read on its own row, with what it returned.
                for (id, what) in items {
                    lines.extend(render::read_group(std::slice::from_ref(what), c.w));
                    lines.extend(c.output(id));
                }
            } else if failed {
                // The reads that worked stay folded; each failure shows.
                let is_failed = |id: &String| c.results.get(id).is_some_and(|r| !r.0);
                let worked: Vec<String> = items.iter().filter(|(id, _)| !is_failed(id)).map(|(_, w)| w.clone()).collect();
                if !worked.is_empty() {
                    lines.extend(render::read_group(&worked, c.w));
                }
                for (id, what) in items.iter().filter(|(id, _)| is_failed(id)) {
                    lines.extend(render::read_group(std::slice::from_ref(what), c.w));
                    lines.extend(c.output(id));
                }
            } else {
                let whats: Vec<String> = items.iter().map(|(_, w)| w.clone()).collect();
                lines = render::read_group(&whats, c.w);
            }
            if let Some((path, url)) = link.as_ref().filter(|_| items.len() == 1) {
                link_path(&mut lines, path, url);
            }
            lines
        });
        self.open_group = Some((group, entry));
        self.tool_entries.insert(id, entry);
    }

    fn raise(&mut self, card: Card, what: &str) {
        self.card = Some(card);
        let seq = self.osc.notify("Kit", &format!("Waiting for {what}"));
        let _ = self.screen.raw(&seq);
    }

    /// A turn ended: marks, progress, a notification, then any queued message.
    fn turn_over(&mut self, ok: bool) {
        self.card = None;
        self.progress = None;
        let seqs = [self.osc.progress(None), self.osc.notify("Kit", if ok { "Done" } else { "Stopped" })];
        for s in seqs {
            let _ = self.screen.raw(&s);
        }
        if !self.queued.is_empty() {
            let next = self.queued.remove(0);
            self.send(next);
        }
    }

    // ---- turns ----

    fn request(&self, text: &str) -> Result<StartRunRequest, String> {
        let model = if self.args.provider == "auto" { routing::ROUTED_MODEL_TOKEN.to_string() } else { self.args.model.clone() };
        let mut r: StartRunRequest = serde_json::from_value(serde_json::json!({
            "runId": self.run_id,
            "workspaceRoot": self.root.to_string_lossy(),
            "mode": if self.mode == Mode::Work { "goal" } else { "plan" },
            "provider": self.args.provider,
            "model": self.args.model,
            "initialText": text,
            "context": null,
            "systemPrompt": system_prompt(&self.root, &model),
        }))
        .map_err(|e| e.to_string())?;
        r.max_turns = self.args.max_turns;
        // The app's Goal policy, as chosen with ⇧⇥. A person's "no" is final:
        // a completion contract would retry what they refused.
        r.require_completion_verification = Some(false);
        let (review, auto) = render::gates(self.mode, self.permission);
        r.require_diff_review = Some(review);
        r.auto_approve_commands = Some(auto);
        r.run_cost_cap_usd = self.args.max_cost_usd;
        r.num_predict = self.args.max_output_tokens;
        r.num_ctx = self.args.context_window;
        // Connectors and child Runs belong to the app; no contract (above).
        r.disabled_tools = ["connector_tools", "connector_call", "spawn_subagent", "consult_advisor", "set_completion_contract"].map(String::from).to_vec();
        Ok(r)
    }

    fn send(&mut self, text: String) {
        let (sent, attached) = files::expand(&self.root, &text);
        self.scroll = 0;
        let shown = text.clone();
        self.commit(Block::User, move |w| render::user_message(&shown, w));
        for (path, n) in attached {
            let url = osc::file_url(&self.root, &path);
            self.commit(Block::Tools, move |w| {
                let mut row = render::tool_row(&format!("{path}  {n} lines"), "attach", w);
                link_path(&mut row[..1], &path, &url);
                row
            });
        }
        let seq = self.osc.progress(Some(true));
        let _ = self.screen.raw(&seq);
        self.block = Block::User;
        let request = match self.request(&sent) {
            Ok(r) => r,
            Err(e) => {
                let _ = self.tx.send(Msg::StartFailed(e));
                return;
            }
        };
        self.running = Some(Instant::now());
        self.live_policy = Some(render::gates(self.mode, self.permission));
        (self.frame, self.turn_tokens, self.turn_chars, self.thinking) = (0, 0, 0, false);
        let (host, runs, tx, id) = (self.host.clone(), self.runs.clone(), self.tx.clone(), self.run_id.clone());
        tokio::spawn(async move {
            // The last turn's loop retires a moment after its result.
            for _ in 0..400 {
                if host.status(&id).0.is_none() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            if let Err(e) = host.start_standalone(crate::agent::admission::RunKind::Terminal, request, runs).await {
                let _ = tx.send(Msg::StartFailed(e));
            }
        });
    }

    /// This project's conversations, newest first: (id, (title, updated)).
    fn sessions(&self) -> Vec<(String, (String, i64))> {
        let root = self.root.to_string_lossy();
        transcripts::list_summaries(&self.runs, None, None)
            .unwrap_or_default()
            .into_iter()
            .filter(|s| s.cwd.as_deref() == Some(root.as_ref()) && s.message_count > 0)
            .take(12)
            .map(|s| {
                // The conversation's first message names it (a summary's
                // title follows the newest turn).
                let first = transcripts::read_events(&self.runs, &s.id).ok().and_then(|events| {
                    super::past::standing(&events).iter().find_map(|e| match e {
                        AgentEvent::UserMessage { text, .. } => Some(text.clone()),
                        _ => None,
                    })
                });
                let text = first.unwrap_or_else(|| s.title.clone());
                let title: String = files::strip(&text).lines().next().unwrap_or("").chars().take(64).collect();
                (s.id, (if title.trim().is_empty() { "Untitled".into() } else { title }, s.updated_ms))
            })
            .collect()
    }

    /// Continue an earlier conversation: paint it, then take its Run id.
    fn resume(&mut self, id: &str) {
        let events = match transcripts::read_events(&self.runs, id) {
            Ok(e) => e,
            Err(e) => {
                self.commit_note(&format!("klide: {e}"), Tone::Del);
                return;
            }
        };
        self.run_id = id.to_string();
        (self.ctx, self.cost, self.route, self.last_answer) = (None, 0.0, None, String::new());
        (self.stream, self.streamed, self.in_fence) = (String::new(), false, false);
        self.hidden.clear();
        self.start_screen();
        self.replaying = true;
        for event in super::past::standing(&events).iter() {
            self.agent(event.clone());
        }
        self.flush_stream(true);
        (self.replaying, self.streamed, self.in_fence) = (false, false, false);
        self.commit_note("── Resumed: your next message continues it ──", Tone::Dim);
    }

    /// `/model`: list the Providers this machine can use, off the UI thread
    /// (a key lookup may touch the Keychain).
    fn open_providers(&mut self) {
        self.card = Some(Card::Pick { kind: PickKind::Provider, items: None, filter: String::new(), sel: 0 });
        let (tx, root) = (self.tx.clone(), self.root.clone());
        tokio::task::spawn_blocking(move || {
            let _ = tx.send(Msg::Providers(provider_choices(&root)));
        });
    }

    fn picked_list(&mut self, kind: PickKind, items: Result<Vec<(String, String)>, String>) {
        let Some(Card::Pick { kind: open, items: slot, sel, .. }) = self.card.as_mut() else { return };
        if *open != kind {
            return;
        }
        match items {
            Ok(list) => {
                // Open on what's in use now.
                let current = match &kind {
                    PickKind::Provider => self.args.provider.clone(),
                    PickKind::Model(_) => self.args.model.clone(),
                };
                *sel = list.iter().position(|(v, _)| *v == current).unwrap_or(0);
                *slot = Some(list);
            }
            Err(e) => {
                self.card = None;
                self.commit_note(&format!("klide: couldn't list models: {e}"), Tone::Del);
            }
        }
    }

    fn pick_key(&mut self, k: KeyEvent) {
        let Some(Card::Pick { kind, items, filter, sel }) = self.card.as_mut() else { return };
        let count = items.as_ref().map(|i| filtered(i, filter).len()).unwrap_or(0);
        match k.code {
            KeyCode::Esc => match kind.clone() {
                PickKind::Model(_) => self.open_providers(),
                PickKind::Provider => self.card = None,
            },
            KeyCode::Char('c') if k.modifiers.contains(KeyModifiers::CONTROL) => self.card = None,
            KeyCode::Up => *sel = sel.saturating_sub(1),
            KeyCode::Down => *sel = (*sel + 1).min(count.saturating_sub(1)),
            KeyCode::PageUp => *sel = sel.saturating_sub(10),
            KeyCode::PageDown => *sel = (*sel + 10).min(count.saturating_sub(1)),
            KeyCode::Backspace => {
                filter.pop();
                *sel = 0;
            }
            KeyCode::Char(c) if !k.modifiers.contains(KeyModifiers::CONTROL) => {
                filter.push(c);
                *sel = 0;
            }
            KeyCode::Enter if count > 0 => {
                let Some(list) = items.as_ref() else { return };
                let value = filtered(list, filter)[(*sel).min(count - 1)].0.clone();
                match kind.clone() {
                    PickKind::Provider if value == "auto" => {
                        self.card = None;
                        (self.args.provider, self.args.model, self.route) = ("auto".into(), String::new(), None);
                        self.model_note("Model: auto  Klide picks the model for each message");
                    }
                    PickKind::Provider => {
                        self.card = Some(Card::Pick { kind: PickKind::Model(value.clone()), items: None, filter: String::new(), sel: 0 });
                        let tx = self.tx.clone();
                        tokio::spawn(async move {
                            let models = crate::models::ai_provider_models(value.clone()).await;
                            let _ = tx.send(Msg::Models(value, models));
                        });
                    }
                    PickKind::Model(provider) => {
                        self.card = None;
                        (self.args.provider, self.args.model, self.route) = (provider.clone(), value.clone(), None);
                        self.model_note(&format!("Model: {provider}/{value}"));
                    }
                }
            }
            _ => {}
        }
    }

    /// A new mode; a turn underway follows the Work policy at once, as the
    /// app's foot bar does (a card already up is answered by the policy).
    /// Plan and Work themselves take effect with the next message.
    /// A turn's Mode itself is fixed at its start; stepping to Plan mid-turn
    /// puts both gates back to asking, the safest the turn can be.
    fn set_mode(&mut self, mode: Mode, permission: Permission) {
        (self.mode, self.permission) = (mode, permission);
        if self.running.is_none() {
            return;
        }
        let Some((reviews, autos)) = self.live_policy else { return };
        let (want_reviews, want_autos) = render::gates(mode, permission);
        use crate::pty_wire::ChatControl;
        if reviews != want_reviews && self.host.control(&self.run_id, ChatControl::EditPolicy { auto_apply: !want_reviews }).is_ok() {
            self.live_policy = Some((want_reviews, autos));
        }
        if autos != want_autos && self.host.control(&self.run_id, ChatControl::CommandPolicy { auto_approve: want_autos }).is_ok() {
            self.live_policy = self.live_policy.map(|(r, _)| (r, want_autos));
        }
    }

    fn stop(&mut self) {
        let _ = self.host.control(&self.run_id, crate::pty_wire::ChatControl::Stop);
    }

    fn command(&mut self, text: &str) {
        let (cmd, arg) = text.split_once(' ').map(|(c, a)| (c, a.trim())).unwrap_or((text, ""));
        match cmd {
            "/mode" => {
                let mode = match (arg, self.mode) {
                    ("plan", _) | ("", Mode::Work) => Mode::Plan,
                    ("work", _) | ("", Mode::Plan) => Mode::Work,
                    (other, _) => return self.commit_note(&format!("klide: /mode wants plan or work, not {other}"), Tone::Del),
                };
                self.set_mode(mode, self.permission);
                let line = render::mode_line(self.mode, self.permission);
                self.model_note(&line);
            }
            "/permissions" => {
                let permission = match arg {
                    "" => self.permission.next(),
                    "review" => Permission::Review,
                    "auto" | "auto-edits" => Permission::AutoEdits,
                    "full" | "full-auto" => Permission::FullAuto,
                    other => return self.commit_note(&format!("klide: /permissions wants review, auto or full, not {other}"), Tone::Del),
                };
                self.set_mode(self.mode, permission);
                let line = format!("Permissions  {}: {}", permission.name(), permission.description());
                self.model_note(&line);
            }
            "/model" => {
                if arg.is_empty() {
                    self.open_providers();
                } else if arg == "auto" {
                    (self.args.provider, self.args.model, self.route) = ("auto".into(), String::new(), None);
                    self.model_note("Model: auto");
                } else {
                    match arg.split_once('/') {
                        Some((p, m)) if !p.is_empty() && !m.is_empty() => {
                            (self.args.provider, self.args.model, self.route) = (p.into(), m.into(), None);
                            self.model_note(&format!("Model: {arg}"));
                        }
                        _ => self.commit_note("klide: /model wants provider/model, e.g. deepseek/deepseek-chat", Tone::Del),
                    }
                }
            }
            "/resume" => {
                if self.running.is_some() {
                    self.commit_note("klide: stop this turn first (esc)", Tone::Del);
                    return;
                }
                let now = transcripts::now_ms();
                let items: Vec<(String, String)> = self
                    .sessions()
                    .into_iter()
                    .filter(|(id, _)| *id != self.run_id)
                    .map(|(id, s)| (id, format!("{}   {}", s.0, ago(now - s.1))))
                    .collect();
                if items.is_empty() {
                    self.commit_note("No earlier conversation in this project yet", Tone::Dim);
                } else {
                    self.card = Some(Card::Resume { items, sel: 0 });
                }
            }
            "/copy" => {
                if self.last_answer.trim().is_empty() {
                    self.commit_note("Nothing to copy yet", Tone::Dim);
                } else {
                    let seq = self.osc.clipboard(self.last_answer.trim());
                    let _ = self.screen.raw(&seq);
                    self.commit_note("Copied Kit's last answer", Tone::Dim);
                }
            }
            "/clear" => {
                if self.running.is_some() {
                    self.commit_note("klide: stop this turn first (esc)", Tone::Del);
                    return;
                }
                self.run_id = transcripts::run_id();
                (self.ctx, self.cost, self.route) = (None, 0.0, None);
                self.start_screen();
            }
            "/exit" | "/quit" => self.quit = true,
            other => self.commit_note(&format!("klide: unknown command {other}"), Tone::Del),
        }
    }

    fn submit(&mut self) {
        let text: String = self.input.iter().collect();
        let text = text.trim().to_string();
        if text.is_empty() {
            return;
        }
        (self.input, self.caret, self.hist_pos, self.menu_sel) = (vec![], 0, None, 0);
        if self.history.last() != Some(&text) {
            self.history.push(text.clone());
        }
        if text.starts_with('/') {
            self.command(&text);
        } else if self.running.is_some() {
            self.queued.push(text);
        } else {
            self.send(text);
        }
    }

    // ---- keys ----

    fn answer_card(&mut self, pick: Option<usize>) {
        let Some(card) = self.card.take() else { return };
        use crate::pty_wire::ChatControl;
        let control = match &card {
            Card::Permission { req, options, sel } => {
                let i = pick.unwrap_or(*sel).min(options.len() - 1);
                let stop = i == options.len() - 1;
                let c = ChatControl::Permission { request_id: Some(req.id.clone()), decision: options[i].1.clone() };
                if stop {
                    let _ = self.host.control(&self.run_id, c);
                    self.stop();
                    return;
                }
                c
            }
            Card::Diff { proposal, sel } => {
                let decision = match pick.unwrap_or(*sel) {
                    0 => serde_json::json!({ "behavior": "apply" }),
                    1 => serde_json::json!({ "behavior": "apply", "scope": "run" }),
                    _ => serde_json::json!({ "behavior": "reject", "note": "The person rejected this edit." }),
                };
                ChatControl::Diff { request_id: Some(proposal.id.clone()), decision }
            }
            Card::Pick { .. } => {
                self.card = Some(card);
                return;
            }
            Card::Resume { items, sel } => {
                if let Some(i) = pick.or(Some(*sel)).filter(|i| *i < items.len()) {
                    let id = items[i].0.clone();
                    self.resume(&id);
                }
                return;
            }
            Card::Question { id, options, sel, .. } => {
                let answer = if options.is_empty() {
                    let a: String = self.input.iter().collect();
                    (self.input, self.caret) = (vec![], 0);
                    a
                } else {
                    options[pick.unwrap_or(*sel).min(options.len() - 1)].clone()
                };
                ChatControl::Question { request_id: Some(id.clone()), answer }
            }
        };
        if self.host.control(&self.run_id, control).is_err() {
            self.card = Some(card);
        }
    }

    fn key(&mut self, ev: Event) {
        match ev {
            Event::Paste(text) => {
                for ch in text.replace("\r\n", "\n").replace('\r', "\n").chars() {
                    self.insert(ch);
                }
            }
            Event::Key(k) if k.kind != KeyEventKind::Release => self.press(k),
            // The next frame reads the new size and renders the conversation
            // again at the new width (`sync_view`).
            Event::Resize(..) => {}
            Event::Mouse(m) => match m.kind {
                MouseEventKind::ScrollUp => self.scroll += 3,
                MouseEventKind::ScrollDown => self.scroll = self.scroll.saturating_sub(3),
                _ => {}
            },
            _ => {}
        }
    }

    fn delete_word_back(&mut self) {
        let start = word_back(&self.input, self.caret);
        self.input.drain(start..self.caret);
        self.caret = start;
        self.menu_sel = 0;
    }

    fn insert(&mut self, ch: char) {
        self.input.insert(self.caret, ch);
        self.caret += 1;
        self.menu_sel = 0;
    }

    fn press(&mut self, k: KeyEvent) {
        let ctrl = k.modifiers.contains(KeyModifiers::CONTROL);
        // The conversation pages whatever has the keyboard, except a picker.
        if !matches!(self.card, Some(Card::Pick { .. })) {
            match k.code {
                KeyCode::PageUp => return self.scroll += self.page.saturating_sub(2).max(1),
                KeyCode::PageDown => return self.scroll = self.scroll.saturating_sub(self.page.saturating_sub(2).max(1)),
                KeyCode::End if ctrl => return self.scroll = 0,
                _ => {}
            }
        }
        // ⇧⇥ (mode) and ctrl-p (permissions) work whatever is up, a card
        // included: stepping to full auto answers a command card, as the
        // app's foot bar does.
        if !matches!(self.card, Some(Card::Pick { .. })) {
            match k.code {
                KeyCode::BackTab => {
                    let mode = if self.mode == Mode::Work { Mode::Plan } else { Mode::Work };
                    return self.set_mode(mode, self.permission);
                }
                KeyCode::Char('p') if ctrl => return self.set_mode(self.mode, self.permission.next()),
                _ => {}
            }
        }
        // Cards with choices take the arrows, digits, ⏎ and esc.
        let choice_count = match &self.card {
            Some(Card::Permission { options, .. }) => options.len(),
            Some(Card::Diff { .. }) => 3,
            Some(Card::Question { options, .. }) => options.len(),
            Some(Card::Resume { items, .. }) => items.len(),
            Some(Card::Pick { .. }) | None => 0,
        };
        if matches!(self.card, Some(Card::Pick { .. })) {
            return self.pick_key(k);
        }
        if matches!(self.card, Some(Card::Resume { .. })) && (k.code == KeyCode::Esc || (ctrl && k.code == KeyCode::Char('c'))) {
            self.card = None;
            return;
        }
        if let (Some(Card::Question { id, .. }), KeyCode::Esc) = (&self.card, k.code) {
            let request_id = Some(id.clone());
            let answer = "The person skipped this question. Decide yourself and say what you assumed.".to_string();
            if self.host.control(&self.run_id, crate::pty_wire::ChatControl::Question { request_id, answer }).is_ok() {
                self.card = None;
            }
            return;
        }
        if choice_count > 0 && !ctrl {
            let sel = match self.card.as_mut() {
                Some(Card::Permission { sel, .. } | Card::Diff { sel, .. } | Card::Question { sel, .. } | Card::Resume { sel, .. }) => sel,
                _ => return,
            };
            match k.code {
                KeyCode::Up | KeyCode::Char('k') => *sel = sel.saturating_sub(1),
                KeyCode::Down | KeyCode::Char('j') => *sel = (*sel + 1).min(choice_count - 1),
                KeyCode::Enter => self.answer_card(None),
                KeyCode::Esc => self.answer_card(Some(choice_count - 1)),
                KeyCode::Char(c) if c.is_ascii_digit() => {
                    let n = c.to_digit(10).unwrap_or(0) as usize;
                    if (1..=choice_count).contains(&n) {
                        self.answer_card(Some(n - 1));
                    }
                }
                _ => {}
            }
            return;
        }
        let mentions = self.mentions();
        if !mentions.is_empty() && !ctrl {
            let sel = self.menu_sel.min(mentions.len() - 1);
            match k.code {
                KeyCode::Up => return self.menu_sel = sel.saturating_sub(1),
                KeyCode::Down => return self.menu_sel = (sel + 1).min(mentions.len() - 1),
                KeyCode::Tab | KeyCode::Enter if !k.modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT) => {
                    if let Some((start, _)) = files::mention_at(&self.input, self.caret) {
                        let insert: Vec<char> = format!("@{} ", mentions[sel]).chars().collect();
                        let n = insert.len();
                        self.input.splice(start..self.caret, insert);
                        self.caret = start + n;
                        self.menu_sel = 0;
                    }
                    return;
                }
                KeyCode::Esc => {
                    self.mention_closed = files::mention_at(&self.input, self.caret).map(|(s, _)| s);
                    return;
                }
                _ => {}
            }
        }
        let menu = self.menu();
        let alt = k.modifiers.contains(KeyModifiers::ALT);
        match k.code {
            KeyCode::Char('c') if ctrl => {
                if !self.input.is_empty() {
                    (self.input, self.caret) = (vec![], 0);
                } else if self.running.is_some() {
                    self.stop();
                } else {
                    self.quit = true;
                }
            }
            KeyCode::Char('d') if ctrl && self.input.is_empty() => self.quit = true,
            KeyCode::Char('a') if ctrl => self.caret = 0,
            KeyCode::Char('e') if ctrl => self.caret = self.input.len(),
            KeyCode::Char('u') if ctrl => {
                self.input.drain(..self.caret);
                self.caret = 0;
            }
            KeyCode::Char('k') if ctrl => {
                let end = line_end(&self.input, self.caret);
                // At a line's end, join the next line (as a shell does).
                let end = if end == self.caret { (end + 1).min(self.input.len()) } else { end };
                self.input.drain(self.caret..end);
            }
            KeyCode::Char('l') if ctrl => self.screen.repaint(),
            KeyCode::Char('o') if ctrl => {
                self.detail = !self.detail;
                self.view_stale = true;
            }
            KeyCode::Char('w') if ctrl => self.delete_word_back(),
            KeyCode::Backspace if alt => self.delete_word_back(),
            KeyCode::Left if alt || ctrl => self.caret = word_back(&self.input, self.caret),
            KeyCode::Right if alt || ctrl => self.caret = word_forward(&self.input, self.caret),
            // ⌥←/⌥→ arrive as esc-b / esc-f in most macOS terminals.
            KeyCode::Char('b') if alt => self.caret = word_back(&self.input, self.caret),
            KeyCode::Char('f') if alt => self.caret = word_forward(&self.input, self.caret),
            KeyCode::Char('d') if alt => {
                let end = word_forward(&self.input, self.caret);
                self.input.drain(self.caret..end);
            }
            KeyCode::Char('j') if ctrl => self.insert('\n'),
            // ⌥ with any other key types its character: on AZERTY, ⌥ makes
            // @, |, [ and ] and some terminals report it as alt.
            KeyCode::Char(c) if !ctrl => self.insert(c),
            KeyCode::Esc => {
                if !menu.is_empty() {
                    (self.input, self.caret) = (vec![], 0);
                } else if self.running.is_some() {
                    self.stop();
                }
            }
            KeyCode::Tab if !menu.is_empty() => {
                let cmd = menu[self.menu_sel.min(menu.len() - 1)].0;
                self.input = format!("{cmd} ").chars().collect();
                self.caret = self.input.len();
            }
            KeyCode::Enter if k.modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT) => self.insert('\n'),
            KeyCode::Enter => {
                if self.caret > 0 && self.input.get(self.caret - 1) == Some(&'\\') {
                    self.input[self.caret - 1] = '\n';
                } else if !menu.is_empty() {
                    let cmd = menu[self.menu_sel.min(menu.len() - 1)].0;
                    self.input = cmd.chars().collect();
                    self.submit();
                } else if matches!(self.card, Some(Card::Question { .. })) {
                    self.answer_card(None);
                } else {
                    self.submit();
                }
            }
            KeyCode::Backspace if self.caret > 0 => {
                self.caret -= 1;
                self.input.remove(self.caret);
                self.menu_sel = 0;
            }
            KeyCode::Delete if self.caret < self.input.len() => {
                self.input.remove(self.caret);
            }
            KeyCode::Left => self.caret = self.caret.saturating_sub(1),
            KeyCode::Right => self.caret = (self.caret + 1).min(self.input.len()),
            KeyCode::Home => self.caret = line_start(&self.input, self.caret),
            KeyCode::End => self.caret = line_end(&self.input, self.caret),
            KeyCode::Up if !menu.is_empty() => self.menu_sel = self.menu_sel.saturating_sub(1),
            KeyCode::Down if !menu.is_empty() => self.menu_sel = (self.menu_sel + 1).min(menu.len() - 1),
            // In a message of several lines, ↑↓ move between its lines first.
            KeyCode::Up if line_start(&self.input, self.caret) > 0 => {
                let (start, col) = (line_start(&self.input, self.caret), self.caret - line_start(&self.input, self.caret));
                let prev = line_start(&self.input, start - 1);
                self.caret = (prev + col).min(start - 1);
            }
            KeyCode::Down if line_end(&self.input, self.caret) < self.input.len() => {
                let col = self.caret - line_start(&self.input, self.caret);
                let next = line_end(&self.input, self.caret) + 1;
                self.caret = (next + col).min(line_end(&self.input, next));
            }
            KeyCode::Up if !self.input.contains(&'\n') && !self.history.is_empty() => {
                let i = self.hist_pos.map_or(self.history.len() - 1, |i| i.saturating_sub(1));
                self.hist_pos = Some(i);
                self.input = self.history[i].chars().collect();
                self.caret = self.input.len();
            }
            KeyCode::Down if self.hist_pos.is_some() => {
                let i = self.hist_pos.unwrap() + 1;
                if i >= self.history.len() {
                    (self.hist_pos, self.input) = (None, vec![]);
                } else {
                    self.hist_pos = Some(i);
                    self.input = self.history[i].chars().collect();
                }
                self.caret = self.input.len();
            }
            _ => {}
        }
    }

    async fn shutdown(&mut self) {
        if self.running.is_some() {
            self.stop();
            let end = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            while self.host.status(&self.run_id).0.is_some() && tokio::time::Instant::now() < end {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        }
        let seqs = [self.osc.progress(None), self.osc.title("")];
        for s in seqs {
            let _ = self.screen.raw(&s);
        }
        self.screen.leave();
        let _ = std::fs::remove_dir_all(&self.scratch);
        if !self.history.is_empty() {
            println!("\x1b[2mKit  conversation kept  `klide -c` to continue it\x1b[0m");
        }
    }
}

/// A Provider's mark: its brand's, Klide's for Auto, none for an endpoint.
fn mark(provider: &str) -> Option<u32> {
    let brand = if provider == "auto" { "auto" } else { crate::providers::lookup(provider)?.brand };
    logos::id(brand)
}

/// Items whose value or label holds every word of the filter.
fn filtered<'a>(items: &'a [(String, String)], filter: &str) -> Vec<&'a (String, String)> {
    let words: Vec<String> = filter.to_lowercase().split_whitespace().map(str::to_string).collect();
    items
        .iter()
        .filter(|(v, l)| {
            let hay = format!("{} {}", v.to_lowercase(), l.to_lowercase());
            words.iter().all(|w| hay.contains(w.as_str()))
        })
        .collect()
}

/// The Providers Kit can run on here: Auto, every hosted API with a key, and
/// the local servers. Subscription CLIs drive their own agent, not Kit.
fn provider_choices(root: &Path) -> Vec<(String, String)> {
    use crate::providers::ProviderGroup;
    let mut out = vec![("auto".to_string(), "Auto   Klide picks the model for each message".to_string())];
    for p in crate::providers::PROVIDERS {
        let ready = match p.group {
            ProviderGroup::Local => "on this Mac",
            ProviderGroup::Hosted if matches!(crate::providers::provider_key_in(p.id, Some(root)), Ok(Some(_))) => "key set",
            _ => continue,
        };
        out.push((p.id.to_string(), format!("{}   {ready}", p.label)));
    }
    for c in crate::custom_providers::list() {
        out.push((c.id.clone(), format!("{}   your endpoint", c.label)));
    }
    out
}

fn diff_options() -> Vec<String> {
    vec!["Yes, apply it".into(), "Yes, and apply the rest of this turn's edits".into(), "No, keep the file as it is".into()]
}

fn ago(ms: i64) -> String {
    let s = (ms / 1000).max(0);
    match s {
        0..=59 => "just now".into(),
        60..=3599 => format!("{}m ago", s / 60),
        3600..=86_399 => format!("{}h ago", s / 3600),
        _ => format!("{}d ago", s / 86_400),
    }
}

/// macOS terminals send ⌥←/⌥→/⌥⌫ as esc followed by `b`, `f` or DEL, and
/// with the kitty keyboard protocol on, crossterm can read that as two keys:
/// Esc, then a plain letter. A key right behind an Esc is read as ⌥ + key.
fn alt_from_esc(ev: Event) -> Vec<Event> {
    use crossterm::event::{poll, read};
    let is_esc = matches!(&ev, Event::Key(k) if k.code == KeyCode::Esc && k.modifiers.is_empty() && k.kind == KeyEventKind::Press);
    if !is_esc || !poll(std::time::Duration::from_millis(15)).unwrap_or(false) {
        return vec![ev];
    }
    match read() {
        Ok(Event::Key(mut k)) if k.modifiers.is_empty() && matches!(k.code, KeyCode::Char('b' | 'f' | 'd') | KeyCode::Backspace) => {
            k.modifiers = KeyModifiers::ALT;
            vec![Event::Key(k)]
        }
        Ok(next) => vec![ev, next],
        Err(_) => vec![ev],
    }
}

/// Where the caret's line starts in the input.
fn line_start(text: &[char], caret: usize) -> usize {
    text[..caret].iter().rposition(|c| *c == '\n').map_or(0, |i| i + 1)
}

/// Where the caret's line ends (its newline, or the end).
fn line_end(text: &[char], caret: usize) -> usize {
    text[caret..].iter().position(|c| *c == '\n').map_or(text.len(), |i| caret + i)
}

/// The start of the word before the caret (spaces first, then the word).
fn word_back(text: &[char], caret: usize) -> usize {
    let mut i = caret;
    while i > 0 && text[i - 1].is_whitespace() {
        i -= 1;
    }
    while i > 0 && !text[i - 1].is_whitespace() {
        i -= 1;
    }
    i
}

/// The end of the word after the caret.
fn word_forward(text: &[char], caret: usize) -> usize {
    let mut i = caret;
    while i < text.len() && text[i].is_whitespace() {
        i += 1;
    }
    while i < text.len() && !text[i].is_whitespace() {
        i += 1;
    }
    i
}



#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caret_moves_by_word_and_line() {
        let t: Vec<char> = "fix the  bug\nin main".chars().collect();
        assert_eq!(word_back(&t, 12), 9);
        assert_eq!(word_back(&t, 9), 4);
        assert_eq!(word_forward(&t, 3), 7);
        assert_eq!(line_start(&t, 15), 13);
        assert_eq!(line_end(&t, 2), 12);
        assert_eq!(line_end(&t, 15), t.len());
    }
}
