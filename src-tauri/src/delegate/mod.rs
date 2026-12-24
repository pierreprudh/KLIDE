// The Delegate module — owns everything that makes a delegate CLI a Delegate.
//
// A Delegate (CONTEXT.md) is an external CLI agent (Claude Code, Codex,
// OpenCode) dispatched into the workspace through a PTY session. Klide
// observes its output; it does not drive its loop. Each CLI differs in spawn
// syntax, resume flags, and how its sessions are recorded on disk — and ALL
// of that per-CLI knowledge belongs here, behind one interface, one adapter
// per CLI. The PTY plumbing (openpty, reader thread, throttled emit) stays in
// pty.rs; it asks an adapter for the command string and knows nothing else.
//
// The shape mirrors `StreamingProvider` in lib.rs: adapters supply the small
// pieces that differ (flags, prefixes, session-id sniffing); the trait's
// provided method does the assembly once.

mod additional;
pub(crate) mod native_permissions;
mod hermes_acp;
pub use additional::{AMP, CURSOR, FACTORY, HERMES};
mod chat;
pub(crate) use chat::{adopt_session, CliThread};
mod chat_server;
pub(crate) mod chat_stream;
mod child;
pub(crate) mod contain;
pub(crate) use chat_stream::summarize_call;
mod claude_code;
mod cli_commands;
mod codex;
mod copilot;
pub mod home;
pub mod mobility;
pub(crate) mod session_db;
mod hosted_sessions;
pub(crate) mod run_sessions;
mod omp;
mod opencode;
mod images;
mod runs;
pub mod status;
mod vibe;
pub(crate) mod antigravity;

pub use chat::run_subscription_chat;
pub use claude_code::ClaudeCode;
pub use claude_code::EFFORT_LEVELS as CLAUDE_EFFORT_LEVELS;
pub use cli_commands::{claude_code_settings, cli_commands, CliCommands};
pub use codex::Codex;
pub use copilot::Copilot;
pub use home::{home_dir, Env, ProcessEnv};
pub use omp::Omp;
pub use opencode::OpenCode;
pub(crate) use runs::{clean_title, fill_worktree_evidence, retain_candidates_in_workspace, worktree_label};
pub use runs::{AgentRun, RunCandidate, RunMessage};
pub use vibe::Vibe;
pub use antigravity::Antigravity;
pub(crate) use vibe::journal_usage_since;

/// The frontend's "no model picked" sentinel (`DEFAULT_MODELS` in
/// src/agent/providers.ts). A delegate spawned or chatted with this model
/// gets NO model flag, so the CLI falls back to its own configured default —
/// forcing a hardcoded model here was overriding what the user set up in the
/// CLI itself (e.g. Claude Code sessions always opening on Sonnet).
pub const CLI_DEFAULT_MODEL: &str = "default";

/// What one headless turn needs beyond its working directory.
///
/// These arrived one at a time — a model, then a session to resume, then the
/// commands the project has already approved — and a fourth positional
/// argument is where an argument list stops being readable. Grouping them also
/// says the right thing: they are one turn's terms, decided by the caller, and
/// an adapter takes what its CLI can express and ignores the rest.
pub struct ChatSpec<'a> {
    /// Empty means "no model picked" — the adapter omits its model flag so the
    /// CLI uses its own default.
    pub model: &'a str,
    /// Selected reasoning effort; absent leaves the CLI default unchanged.
    pub effort: Option<&'a str>,
    /// A session this conversation already opened, to continue instead of
    /// replacing. See [`Delegate::resumes_sessions`].
    pub resume: Option<&'a str>,
    /// Klide's MCP server for this conversation (`Delegate::mcp_wiring`),
    /// when the caller registered it — a Focus turn carries the same
    /// coordination tools a PTY session does. Applied by
    /// [`Delegate::chat_stream_invocation`]; the prose-only fallback never
    /// gets it, since no adapter with a prose-only mode has an MCP client.
    pub mcp: Option<&'a McpWiring>,
    /// Commands this project has already approved in Klide
    /// (`agent::command_allowlist`), exact or wildcard.
    ///
    /// A delegate runs its own permission layer, and a headless turn has no
    /// terminal to answer it in — so anything outside the CLI's own safe set is
    /// refused outright, with no prompt and no way to say yes. Handing over the
    /// approvals the user already granted is what makes the turn able to work
    /// without widening the posture to "allow everything".
    pub allowed_commands: &'a [String],
}

/// What a Delegate CLI needs to know to start Klide's embedded MCP server as
/// its stdio child: the binary, its args, the bridge URL the child must carry
/// (as the server's own `env`, because MCP clients hand a stdio child a
/// filtered environment, not the CLI's), and where a config file may be
/// written when the CLI reads its MCP servers from one.
#[derive(Clone)]
pub struct McpServerSpec {
    pub command: String,
    pub args: Vec<String>,
    /// Where the app publishes the bridge's live port and token. A path, never
    /// a URL: a Delegate outlives the app, and a baked-in port would be dead
    /// after the next restart.
    pub endpoint_path: String,
    /// The PTY session id this server speaks for.
    pub session_id: String,
    /// The 0600 file holding this session's bridge secret. A path, never the
    /// secret: config files here are world-readable and Codex's `-c` overrides
    /// sit in argv, where `ps` shows them.
    pub secret_path: String,
    pub config_dir: String,
    /// Filesystem-safe stem for any config file this session writes.
    pub file_stem: String,
    /// Also start `klide mcp connectors` (`connector_relay.rs`): the
    /// connectors switched on in Klide, as a second server beside this one.
    pub connectors: bool,
}

impl McpServerSpec {
    /// The environment the MCP server itself needs. It goes in the server's own
    /// `env` block because MCP clients hand a stdio child a filtered
    /// environment rather than the CLI's.
    fn env_pairs(&self) -> [(&'static str, &str); 3] {
        [
            (crate::mcp_server::ENV_ENDPOINT, self.endpoint_path.as_str()),
            (crate::mcp_server::ENV_SESSION, self.session_id.as_str()),
            (
                crate::mcp_server::ENV_SECRET_FILE,
                self.secret_path.as_str(),
            ),
        ]
    }

    /// The argv of the connectors server, when this session gets one. Same
    /// binary, same environment; only the subcommand differs.
    fn connectors_args(&self) -> Option<Vec<String>> {
        self.connectors
            .then(|| vec!["mcp".to_string(), crate::connector_relay::SUBCOMMAND.to_string()])
    }

    fn env_json(&self) -> serde_json::Value {
        serde_json::Value::Object(
            self.env_pairs()
                .into_iter()
                .map(|(k, v)| (k.to_string(), serde_json::Value::String(v.to_string())))
                .collect(),
        )
    }
}

/// How one CLI is told about the MCP server: arguments appended to its
/// command (a PTY spawn shell-quotes them, a headless turn passes them as
/// is), extra process env, and files to write before spawn.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct McpWiring {
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub files: Vec<(String, String)>,
}

pub trait Delegate: Sync {
    fn mobility(&self) -> Option<&'static mobility::Capability> {
        mobility::capability(self.id())
    }

    /// A bidirectional ACP turn, rather than a one-way stdout stream.
    fn uses_acp(&self, _spec: &ChatSpec) -> bool {
        false
    }
    /// Klide's provider id for this delegate, e.g. "claude-code". This is the
    /// `source` field on every Run the adapter parses.
    fn id(&self) -> &'static str;

    /// The CLI binary name, resolved through the user's login shell PATH.
    fn binary(&self) -> &'static str;

    /// The human name every surface uses — "Claude Code", not "claude-code".
    /// One truth: the Provider registry's subscription row, the account
    /// switcher, the commit co-author line and the frontend's mirror
    /// (`src/delegates.ts`) all read it from here.
    fn label(&self) -> &'static str;

    // ── Home ─────────────────────────────────────────────────────────────
    //
    // Where this CLI keeps its config, sessions and logins — honouring the
    // CLI's own override variable, read through `env` so a test can move a
    // home without touching the process. Every other module asks these;
    // none spells `~/.codex` itself (home.rs has the source scan that keeps
    // it so). `None` only when there is no home to resolve against.

    /// The CLI's configuration root (`$CODEX_HOME`, `$CLAUDE_CONFIG_DIR`,
    /// `$XDG_CONFIG_HOME/opencode`, `~/.omp`).
    fn config_home(&self, env: &dyn Env) -> Option<std::path::PathBuf>;

    /// Where the CLI records its sessions and state. Default: the config
    /// root — only OpenCode keeps an XDG data dir apart from its config.
    fn data_home(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        self.config_home(env)
    }

    /// The directory `discover_runs` walks — the root Klide is allowed to
    /// read transcripts from. Default: the data root.
    fn sessions_dir(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        self.data_home(env)
    }

    /// The config file Klide reads or writes on this CLI's behalf — the
    /// status-hook installer, the gateway's un-inject, connector discovery
    /// all name this one file. `None`: the CLI has no such file Klide touches.
    fn config_file(&self, _env: &dyn Env) -> Option<std::path::PathBuf> {
        None
    }

    /// The files holding this CLI's login, in the order the account switcher
    /// snapshots them. Empty for a CLI whose login is not a file (Claude
    /// Code's is in the keychain; omp's keys ride the shell environment).
    fn auth_files(&self, _env: &dyn Env) -> Vec<std::path::PathBuf> {
        Vec::new()
    }

    /// The files holding this CLI's credentials, wherever its home is today —
    /// what a contained command may never read. Wider than [`auth_files`]
    /// where a login can also sit in a file Klide does not snapshot (Claude
    /// Code's keychain fallback, OpenCode's config-home copy).
    ///
    /// [`auth_files`]: Delegate::auth_files
    fn secret_files(&self, env: &dyn Env) -> Vec<std::path::PathBuf> {
        self.auth_files(env)
    }

    /// The folders and files this CLI writes as it works (sessions,
    /// settings, its login), opened when a Linux Run host starts it inside
    /// the sandbox (`contain.rs`). `None` means it hasn't been checked under
    /// the sandbox yet, and runs uncontained until it is. `env` is the
    /// host's environment; `command` holds only what the command itself sets
    /// (a bridged source pointing the CLI at a folder of its own).
    fn contained_state(&self, _env: &dyn Env, _command: &dyn Env) -> Option<contain::ContainedState> {
        None
    }

    /// The CLI's own on-disk model list, when it keeps one Klide reads.
    fn models_cache(&self, _env: &dyn Env) -> Option<std::path::PathBuf> {
        None
    }

    /// Whether Klide can snapshot and switch this CLI's login (accounts.rs).
    /// True exactly for the CLIs with an `AccountProvider`; the test
    /// `every_delegate_is_accounted_for` holds the two together.
    fn supports_accounts(&self) -> bool {
        false
    }

    /// Whether the installed CLI still uses this backend's credential format.
    /// Kept separate from the static catalog so live account controls can
    /// disable snapshots after a major CLI upgrade.
    fn account_snapshots_available(&self) -> bool {
        self.supports_accounts()
    }

    /// Whether a run's `key` is a transcript path under `sessions_dir` (so a
    /// read must be contained there) rather than an id the parser looks up
    /// itself. Default: a path — three of the four keep JSONL on disk.
    fn run_key_is_path(&self) -> bool {
        true
    }

    /// Command prefix for a dispatch. Default: the bare binary (its TUI).
    /// Adapters override when the CLI needs a subcommand to accept a prompt.
    fn spawn_prefix(&self, _has_task: bool, _resuming: bool) -> String {
        self.binary().to_string()
    }

    /// Per-launch configuration for a CLI whose interactive entry point
    /// cannot express the selection with command-line flags.
    fn spawn_env(
        &self,
        _model: Option<&str>,
        _effort: Option<&str>,
    ) -> Result<Vec<(String, String)>, String> {
        Ok(Vec::new())
    }

    /// The flag fragment selecting a model, with a leading space — each CLI
    /// spells it differently (`--model` vs `-m`). `model` arrives trimmed
    /// and non-empty.
    fn model_arg(&self, model: &str) -> String;

    /// Some CLIs take their model exclusively from the resumed session.
    fn accepts_model_on_resume(&self) -> bool {
        true
    }

    /// The fragment continuing a past session, with a leading space.
    /// `session_id` arrives trimmed and non-empty.
    fn resume_arg(&self, session_id: &str) -> String;

    /// The fragment selecting a reasoning effort, with a leading space, for a
    /// CLI that has such a switch. The default is `None`: most CLIs don't take
    /// one from Klide, and inventing a flag would just make the launch fail.
    /// `level` arrives trimmed and non-empty. Adapters whose effort flag
    /// applies only to new sessions can omit it when resuming.
    fn effort_arg(&self, _level: &str, _resuming: bool) -> Option<String> {
        None
    }

    /// Try to pull the CLI's own session id out of early PTY output, so
    /// Mission Control can link the run back to its parent. Most CLIs don't
    /// announce one — the default finds nothing.
    fn extract_session_id(&self, _output: &str) -> Option<String> {
        None
    }

    /// Build the full shell command for a PTY dispatch. Provided once for all
    /// adapters: `{prefix}{resume}{model} {task}`, every value shell-quoted.
    /// Flags are only inserted when the caller actually picked a value, so
    /// each CLI falls back to its own default otherwise. The frontend's
    /// [`CLI_DEFAULT_MODEL`] sentinel counts as "no value" — it means "let
    /// the CLI use whatever its own settings choose".
    fn spawn_command(
        &self,
        task: Option<&str>,
        model: Option<&str>,
        resume_session_id: Option<&str>,
        effort: Option<&str>,
    ) -> String {
        let task = task.map(str::trim).filter(|t| !t.is_empty());
        let model = model
            .map(str::trim)
            .filter(|m| !m.is_empty() && !m.eq_ignore_ascii_case(CLI_DEFAULT_MODEL));
        let resume = resume_session_id.map(str::trim).filter(|s| !s.is_empty());
        let effort = effort.map(str::trim).filter(|e| !e.is_empty());

        let prefix = self.spawn_prefix(task.is_some(), resume.is_some());
        let resume_arg = resume.map(|id| self.resume_arg(id)).unwrap_or_default();
        let model_arg = model
            .filter(|_| resume.is_none() || self.accepts_model_on_resume())
            .map(|m| self.model_arg(m))
            .unwrap_or_default();
        let effort_arg = effort
            .and_then(|level| self.effort_arg(level, resume.is_some()))
            .unwrap_or_default();
        match task {
            Some(t) => format!(
                "{prefix}{resume_arg}{model_arg}{effort_arg} {}",
                shell_quote(t)
            ),
            None => format!("{prefix}{resume_arg}{model_arg}{effort_arg}"),
        }
    }

    /// Trim + require a Mission task prompt, or a per-CLI error. Shared by the
    /// `mission_command` impls so each adapter only spells its own flags.
    fn mission_task<'a>(&self, task: Option<&'a str>) -> Result<&'a str, String> {
        task.map(str::trim)
            .filter(|task| !task.is_empty())
            .ok_or_else(|| format!("{} Mission dispatch requires a task prompt.", self.binary()))
    }

    /// The model flag fragment (leading space) for a Mission command, honoring
    /// the [`CLI_DEFAULT_MODEL`] sentinel exactly as `spawn_command` does.
    fn mission_model_arg(&self, model: Option<&str>) -> String {
        model
            .map(str::trim)
            .filter(|model| !model.is_empty() && !model.eq_ignore_ascii_case(CLI_DEFAULT_MODEL))
            .map(|model| self.model_arg(model))
            .unwrap_or_default()
    }

    /// Build a bounded one-shot command for a durable Mission Task. Unlike a
    /// normal Delegate TUI this command must exit after one turn, giving the
    /// Mission supervisor durable settlement evidence. Per-CLI flags stay
    /// behind this seam; process exit still requires explicit operator review
    /// before the Task is accepted.
    fn mission_command(&self, task: Option<&str>, model: Option<&str>) -> Result<String, String> {
        let _ = (task, model);
        Err(format!(
            "{} does not support one-shot Mission dispatch.",
            self.binary()
        ))
    }

    /// Register Klide's MCP server for one session. `None` (the default) means
    /// this CLI has no MCP client Klide knows how to configure per-session, and
    /// it runs without coordination tools — exactly as before.
    fn mcp_wiring(&self, _spec: &McpServerSpec) -> Option<McpWiring> {
        None
    }

    /// Argument vector for a one-shot headless chat invocation — prompt on
    /// stdin, plain text on stdout (the AI panel's subscription chat path).
    /// `model` may be empty — then the adapter must omit its model flag so
    /// the CLI uses its own default. Err for CLIs that only work as
    /// interactive PTY delegates.
    fn chat_args(&self, cwd: &str, model: &str) -> Result<Vec<String>, String>;

    /// Build the runnable one-shot command: resolve the binary (PATH plus
    /// known install locations), then apply `chat_args`. Resolution comes
    /// first so a missing CLI reports "not installed" rather than the
    /// PTY-only error.
    fn chat_invocation(&self, cwd: &str, model: &str) -> Result<tokio::process::Command, String> {
        let cli = crate::cli::resolve_command(self.binary())?;
        let args = self.chat_args(cwd, model)?;
        let mut command = tokio::process::Command::new(cli);
        command.envs(self.headless_env());
        let env = self.chat_source_env(cwd, model)?;
        command
            .current_dir(cwd)
            .args(args)
            .args(self.chat_source_args(model, &env)?)
            .envs(env);
        Ok(command)
    }

    /// Args for a headless turn that reports its own work line by line, when
    /// this CLI can (`claude --output-format stream-json`). `None` means "prose
    /// only" and the caller falls back to [`Delegate::chat_args`], so a CLI
    /// without a structured mode keeps working — it just shows no tool rows.
    ///
    /// `spec.resume` is a session id this CLI reported earlier (as
    /// [`StreamItem::Session`](chat_stream::StreamItem::Session)) for the same
    /// conversation. When it is `Some`, the adapter must continue that session
    /// rather than open a new one — that is what lets the caller send only the
    /// newest message instead of re-folding the whole transcript into every
    /// turn. An adapter that cannot resume ignores it and keeps working; the
    /// caller re-sends the full history whenever no adapter took the id.
    fn chat_stream_args(&self, _cwd: &str, _spec: &ChatSpec) -> Option<Vec<String>> {
        None
    }

    /// The flag that attaches one photo file to a headless turn, repeated per
    /// photo (`images.rs`). `None` — the default — means this CLI has none, and
    /// the photo paths go in the prompt for its own file reader to open.
    fn image_flag(&self) -> Option<&'static str> {
        None
    }

    /// For a CLI without [`Delegate::image_flag`] whose file reader is fenced
    /// to its workspace: the flag that grants it one more folder, so it can
    /// open the photos staged outside the workspace.
    fn image_dir_flag(&self) -> Option<&'static str> {
        None
    }

    /// How to ask this CLI for the `/` commands it runs itself when one is
    /// sent as a headless message. `None` — the default — means it has no such
    /// commands Klide can offer, and it is never started to find out.
    fn slash_command_probe(&self, _cwd: &str) -> Option<Result<cli_commands::SlashProbe, String>> {
        None
    }

    /// One line of the probe's output, read as the command list when it is
    /// one. By default the list is the stream's own
    /// [`StreamItem::Commands`](chat_stream::StreamItem::Commands).
    fn parse_probe_line(&self, line: &str) -> Option<CliCommands> {
        self.parse_stream_line(line)
            .into_iter()
            .find_map(|item| match item {
                chat_stream::StreamItem::Commands(commands) => Some(commands),
                _ => None,
            })
    }

    /// A probe line that names a URL serving the command list (a CLI that
    /// answers over its local server rather than on stdout).
    fn probe_fetch_url(&self, _line: &str) -> Option<String> {
        None
    }

    /// The body that URL served, read as the command list.
    fn parse_probe_body(&self, _body: &str) -> Option<CliCommands> {
        None
    }

    /// How this CLI runs one of its commands headless, when it is not by
    /// reading `/name args` as the message: the extra arguments, with only
    /// `args` then sent as the message (`opencode run --command name`).
    fn run_command_args(&self, _name: &str) -> Option<Vec<String>> {
        None
    }

    /// The flag that adds text to this CLI's system prompt for one run, so a
    /// `/` command sent verbatim still carries Klide's mode instructions.
    fn append_system_prompt_flag(&self) -> Option<&'static str> {
        None
    }

    /// Whether [`Delegate::chat_stream_args`] honours a `resume` id. The runner
    /// asks *before* building the prompt, because the answer decides what the
    /// prompt is: a resuming turn sends one message, a fresh one sends the
    /// whole conversation. Answering `true` while ignoring the id would drop
    /// every earlier turn on the floor.
    fn resumes_sessions(&self) -> bool {
        false
    }

    /// Read one line of this CLI's structured stream into the shared
    /// [`StreamItem`](chat_stream::StreamItem) vocabulary.
    ///
    /// Each CLI has its own dialect — Claude Code splits a call and its result
    /// across two Anthropic-shaped lines, OpenCode packs both into one event
    /// keyed by `callID` — and that knowledge belongs to the adapter, not to a
    /// switch in the runner. The default reads nothing, which is correct for a
    /// CLI with no structured mode: it never gets called, because
    /// [`Delegate::chat_stream_args`] returned `None`.
    ///
    /// An unrecognised or malformed line must yield no items rather than an
    /// error — a new line type in a future release must not fail a turn.
    fn parse_stream_line(&self, _line: &str) -> Vec<chat_stream::StreamItem> {
        Vec::new()
    }

    /// A local server that streams this CLI's turn while it is written, for a
    /// CLI whose stdout only reports a text part once it is finished (see
    /// `chat_server.rs`). `None` — the default — runs the turn on stdout alone.
    fn chat_server(&self, _spec: &ChatSpec) -> Option<Box<dyn chat_server::ChatServer>> {
        None
    }

    /// The structured-stream twin of [`Delegate::chat_invocation`]. `None` when
    /// this CLI has no structured mode; `Some(Err)` when it has one but the
    /// binary could not be resolved.
    fn chat_stream_invocation(
        &self,
        cwd: &str,
        spec: &ChatSpec,
    ) -> Option<Result<tokio::process::Command, String>> {
        let args = self.chat_stream_args(cwd, spec)?;
        Some(crate::cli::resolve_command(self.binary()).and_then(|cli| {
            let mut command = tokio::process::Command::new(cli);
            command.current_dir(cwd).args(args);
            if let Some(mcp) = spec.mcp {
                command.args(&mcp.args);
                command.envs(mcp.env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
            }
            command.envs(self.headless_env());
            command.envs(self.chat_stream_env(spec));
            let env = self.chat_source_env(cwd, spec.model)?;
            command
                .args(self.chat_source_args(spec.model, &env)?)
                .envs(env);
            Ok(command)
        }))
    }

    /// Credentials and endpoint for an explicitly selected intelligence
    /// source. The async chat host prepares long-running bridges beforehand.
    fn chat_source_env(&self, _cwd: &str, _model: &str) -> Result<Vec<(String, String)>, String> {
        Ok(Vec::new())
    }

    fn chat_source_args(
        &self,
        _model: &str,
        _env: &[(String, String)],
    ) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }

    /// Environment every headless turn of this CLI carries, prose or
    /// structured — how it names the caller, say. The interactive PTY never
    /// gets it: that one *is* the CLI's own front end.
    fn headless_env(&self) -> Vec<(String, String)> {
        Vec::new()
    }

    /// Environment a *headless* structured turn needs and a PTY launch must
    /// not inherit — the per-call MCP timeout that lets a relayed permission
    /// prompt wait for a person, say. Empty by default.
    fn chat_stream_env(&self, _spec: &ChatSpec) -> Vec<(String, String)> {
        Vec::new()
    }

    // ── Run listing (Mission Control) ────────────────────────────────────

    /// Every run this delegate has left on disk, as cheap (key, mtime)
    /// candidates. Discovery never parses — the board sorts and pages
    /// candidates from all delegates first, then parses only one page.
    fn discover_runs(&self, env: &dyn Env) -> Vec<RunCandidate>;

    /// The candidates that could belong to `workspace_root`, narrowed as cheaply
    /// as this CLI's storage layout allows. Discovery owns this because only the
    /// adapter knows where the answer is stored — a column, a directory name, a
    /// transcript header.
    ///
    /// The contract is one-sided: over-including is fine (the caller confirms
    /// every parsed run's real `cwd`), but dropping a candidate that does belong
    /// to the workspace makes the run vanish from the board. When in doubt, keep.
    ///
    /// The default probes each transcript's head for its `cwd`, which is where
    /// all three JSONL delegates record it.
    fn discover_runs_for_workspace(
        &self,
        env: &dyn Env,
        workspace_root: &str,
    ) -> Vec<RunCandidate> {
        retain_candidates_in_workspace(self.discover_runs(env), workspace_root)
    }

    /// A parser for this delegate's runs. One is created per page, not per
    /// candidate, so adapters can hold resources that are expensive to open
    /// (OpenCode's SQLite connection, Codex's title index) across the page.
    fn run_parser(&self, env: &dyn Env) -> Box<dyn RunParser>;

    /// A stamp of every input to `run_parser` *other than the transcript itself*
    /// — `0` when there is none. The run memo keys a remembered parse on the
    /// transcript's mtime and length plus this, so a sidecar that changes on its
    /// own (Codex's title index) still invalidates it.
    fn parse_inputs_stamp(&self, _env: &dyn Env) -> u64 {
        0
    }

    /// Whether Klide can import this CLI's recorded sessions. Launch-only
    /// adapters opt out of session handoff instructions until they have a parser.
    fn supports_session_import(&self) -> bool {
        true
    }

    /// The run's conversation for the Mission Control detail pane. `key` is
    /// the same value `discover_runs` produced — a transcript path or a
    /// session id, depending on the CLI.
    fn read_run(&self, env: &dyn Env, key: &str) -> Result<Vec<RunMessage>, String>;

    // ── Authentication & install (subscription status) ───────────────────
    //
    // How a CLI logs in, how to ask whether it's logged in, and where its
    // binary hides when it isn't on PATH — all per-CLI knowledge, so it lives
    // behind the seam with everything else. `ai_subscription_status` and
    // `resolve_command` in lib.rs ask the adapter; they hold no CLI strings.

    /// Shell commands the user can run to authenticate this CLI, shown when it
    /// is installed but not logged in. Default: none — the CLI needs no login.
    fn login_commands(&self) -> Vec<String> {
        Vec::new()
    }

    /// Whether the CLI is currently authenticated, plus a human detail line.
    /// `command_path` is the resolved binary to invoke. Default: a CLI with no
    /// login is usable as soon as it is installed (OpenCode's posture).
    fn check_auth(&self, _command_path: &str) -> Result<(bool, String), String> {
        Ok((true, format!("{} CLI is installed.", self.binary())))
    }

    /// Absolute paths to probe when the binary isn't found on PATH. `home` is
    /// the user's home dir. Default: none — PATH is expected to be enough.
    fn install_paths(&self, _home: &str) -> Vec<String> {
        Vec::new()
    }

    /// The CLI's official installer as one shell command, run in a visible
    /// terminal when the person clicks Install — and, on success, the CLI
    /// itself, so its first-run sign-in follows in the same window. A failure
    /// must stay on screen until the person dismisses it. `None` (the
    /// default): Klide offers no install, only the docs link.
    fn install_command(&self) -> Option<String> {
        None
    }

    // ── Version & update ────────────────────────────────────────────────
    //
    // Klide launches whatever binary the login shell hands it and, until now,
    // never looked at which version that was. A stale CLI then failed as a
    // provider error with nothing to explain it — a PATH `codex` 0.147.0 next
    // to a 0.153.4 install answered `400: The 'gpt-6-astra' model requires a
    // newer version of Codex`. The version is a fact about the machine, so it
    // belongs on the row that says the CLI is installed.

    /// Arguments that make this CLI print its own version, and exit.
    /// Default: `--version`, which all four delegates answer.
    fn version_args(&self) -> &'static [&'static str] {
        &["--version"]
    }

    /// The CLI's own updater, as the arguments following the binary — each
    /// spells it differently (`update` vs `upgrade`). `None` means this CLI
    /// has no updater of its own and Klide must not invent one: an install
    /// Klide didn't perform is not an install Klide may replace.
    fn update_args(&self) -> Option<&'static [&'static str]> {
        None
    }

    /// Where this CLI publishes its releases, as an npm package name.
    ///
    /// The updater is the authority on *installing*, but it can only answer
    /// "is there something newer?" by doing the install — all four CLIs check
    /// and update in one step. The registry answers the question on its own,
    /// which is what a "check for updates" button has to do. `None` means
    /// Klide cannot tell whether this CLI is behind, and says so rather than
    /// guessing.
    fn release_package(&self) -> Option<&'static str> {
        None
    }

    /// The CLI's version line, reduced to the number. Default: the first
    /// token that looks like one, which covers `2.1.274 (Claude Code)`,
    /// `codex-cli 0.154.0`, `1.18.31` and `omp/15.13.3` alike. An adapter
    /// overrides only if its CLI says something stranger.
    fn parse_version(&self, output: &str) -> Option<String> {
        first_version_token(output)
    }

    /// Install (or refresh) this CLI's Klide status hooks — env-guarded
    /// lifecycle hooks in the CLI's own config that POST normalized state to
    /// Klide's loopback hook server (see `status.rs`). Called before every
    /// PTY dispatch; must be idempotent. Returns whether anything was
    /// written. Default: the CLI has no hook mechanism — do nothing.
    fn ensure_status_hooks(&self, _env: &dyn Env) -> Result<bool, String> {
        Ok(false)
    }
}

/// The first token in a `--version` line that reads as a version number.
///
/// A CLI answers in whatever shape it likes — bare (`1.18.31`), prefixed
/// (`codex-cli 0.154.0`), slashed (`omp/15.13.3`) or suffixed
/// (`2.1.274 (Claude Code)`). All four reduce the same way: take each
/// whitespace-separated token, drop anything up to a `/` or a leading `v`,
/// and accept the first that starts with a digit and carries a dot.
pub fn first_version_token(output: &str) -> Option<String> {
    output.split_whitespace().find_map(|token| {
        let token = token.rsplit('/').next().unwrap_or(token);
        let token = token.strip_prefix('v').unwrap_or(token);
        let token = token.trim_matches(|c: char| !c.is_ascii_alphanumeric());
        let looks_like_a_version = token.starts_with(|c: char| c.is_ascii_digit())
            && token.contains('.')
            && token
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '+');
        looks_like_a_version.then(|| token.to_string())
    })
}

/// Parses one delegate's run candidates into board rows. Holding this as a
/// value (rather than a method on the stateless adapter) is what lets each
/// CLI keep per-page state.
pub trait RunParser {
    fn parse(&self, key: &str) -> Option<AgentRun>;
}

/// The registry — one adapter per delegate CLI Klide can dispatch.
pub const ALL: [&dyn Delegate; 11] = [
    &ClaudeCode,
    &Codex,
    &OpenCode,
    &Omp,
    &AMP,
    &CURSOR,
    &FACTORY,
    &Copilot,
    &HERMES,
    &Vibe,
    &Antigravity,
];

/// Every Delegate's [`Delegate::secret_files`], for the command sandbox's
/// read denies: the adapters say where a login lives, nobody else spells it.
pub fn secret_files(env: &dyn Env) -> Vec<std::path::PathBuf> {
    ALL.iter()
        .flat_map(|delegate| delegate.secret_files(env))
        .collect()
}

pub fn lookup(provider: &str) -> Option<&'static dyn Delegate> {
    ALL.into_iter().find(|d| d.id() == provider)
}

/// The facts about one Delegate a surface shows without spawning it. The
/// frontend keeps a pinned copy in `src/delegates.ts` (a type union and the
/// module-level label maps cannot wait on IPC); `frontend_catalog_matches_all`
/// reads that file and fails the build when the copy drifts from the adapters.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegateFacts {
    pub id: &'static str,
    pub label: &'static str,
    pub binary: &'static str,
    pub supports_accounts: bool,
}

pub fn catalog() -> Vec<DelegateFacts> {
    ALL.iter()
        .map(|d| DelegateFacts {
            id: d.id(),
            label: d.label(),
            binary: d.binary(),
            supports_accounts: d.supports_accounts(),
        })
        .collect()
}

/// One run of one delegate by the id the CLI itself knows it as — the
/// `--resume` id. Only the candidate whose key *is* that id (or whose file is
/// named by it) is parsed, so answering "which project was this session in?"
/// for a `klide://resume` link costs one stat walk and one parse, never a
/// page of transcripts. `None`: unknown delegate, or no such session on disk.
pub fn find_run(env: &dyn Env, provider: &str, session_id: &str) -> Option<AgentRun> {
    if session_db::handles(provider) {
        return session_db::read(provider, session_id, env, false).ok().map(|s| s.row);
    }
    let delegate = ALL.iter().find(|d| d.id() == provider)?;
    let stamp = delegate.parse_inputs_stamp(env);
    let parser = delegate.run_parser(env);
    delegate
        .discover_runs(env)
        .into_iter()
        .filter(|c| {
            c.key == session_id
                || (mobility::store(provider) == Some(mobility::Store::Copilot)
                    && std::path::Path::new(&c.key).parent().and_then(|p| p.file_name()).is_some_and(|s| s == session_id))
                || std::path::Path::new(&c.key)
                    .file_stem()
                    .is_some_and(|stem| {
                        let stem = stem.to_string_lossy();
                        stem == session_id
                            || stem.ends_with(&format!("-{session_id}"))
                            || stem.ends_with(&format!("_{session_id}"))
                    })
        })
        .filter_map(|candidate| {
            PARSED_RUNS.get_or_compute(std::path::Path::new(&candidate.key), stamp, |_| {
                parser.parse(&candidate.key)
            })
        })
        .find(|run| run.id == session_id)
}

/// The session of one delegate that `workspace_root` saw last — what a
/// `klide://resume` link without a session id means, for a CLI that doesn't
/// tell its shell its own id. Newest by transcript mtime, confirmed by the
/// parsed `cwd` (a glob-named folder can hold a cousin project's sessions).
pub fn find_latest_run(env: &dyn Env, provider: &str, workspace_root: &str) -> Option<AgentRun> {
    let delegate = ALL.iter().find(|d| d.id() == provider)?;
    let stamp = delegate.parse_inputs_stamp(env);
    let mut candidates = delegate.discover_runs_for_workspace(env, workspace_root);
    candidates.sort_by_key(|c| std::cmp::Reverse(c.mtime_ms));
    let parser = delegate.run_parser(env);
    candidates
        .into_iter()
        .take(MAX_WORKSPACE_MISSES)
        .filter_map(|c| {
            PARSED_RUNS.get_or_compute(std::path::Path::new(&c.key), stamp, |_| {
                parser.parse(&c.key)
            })
        })
        .find(|run| run_matches_workspace(run, workspace_root))
}

/// One page of recent runs across every delegate, newest first. Stat-and-sort
/// is cheap; only the requested page (offset..offset+limit) is parsed, so big
/// histories stay fast and the UI can lazily page in older runs.
pub fn list_runs(env: &dyn Env, limit: usize, offset: usize) -> Vec<AgentRun> {
    list_runs_matching(env, limit, offset, &[], None)
}

/// One page of recent runs constrained to a workspace. Unlike frontend
/// filtering after `list_runs`, this pages AFTER matching, so a busy different
/// project cannot push older current-workspace runs out of the first page.
pub fn list_runs_for_workspace(
    env: &dyn Env,
    limit: usize,
    offset: usize,
    workspace_root: &str,
) -> Vec<AgentRun> {
    list_runs_in_workspaces(env, limit, offset, &[workspace_root])
}

/// Page one scoped ledger across the main checkout and recorded worktrees.
pub(crate) fn list_runs_in_workspaces(
    env: &dyn Env,
    limit: usize,
    offset: usize,
    workspace_roots: &[&str],
) -> Vec<AgentRun> {
    list_runs_matching(env, limit, offset, workspace_roots, None)
}

/// Filter before limiting, so unrelated recent sessions cannot hide a match.
pub fn list_runs_filtered(
    env: &dyn Env,
    limit: usize,
    workspace_root: Option<&str>,
    matches: &dyn Fn(&AgentRun) -> bool,
) -> Vec<AgentRun> {
    list_runs_matching(env, limit, 0, workspace_root.as_slice(), Some(matches))
}

/// What a conversation following a session it did not start learns each
/// tick (`delegate_session_tail`): the session's status, re-read against
/// the clock so a turn the CLI abandoned settles to `done`, and — only when
/// the transcript moved since `seen` — its messages, folded afresh.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTail {
    /// Where the transcript stands: mtime + length for a file-backed session,
    /// last write + message count for one the adapter reads from a database.
    /// Opaque to the caller — it hands the stamp back as `seen` next tick.
    pub stamp: String,
    /// `running` / `waiting` / `done`, the same vocabulary as `AgentRun.status`.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub messages: Option<Vec<RunMessage>>,
}

/// `(provider, session) → run key`, so a follower pays the sessions-dir walk
/// of `find_run` once and a stat per tick after that.
static SESSION_KEYS: std::sync::Mutex<Option<std::collections::HashMap<(String, String), String>>> =
    std::sync::Mutex::new(None);

fn remembered_session_key(provider: &str, session: &str) -> Option<String> {
    SESSION_KEYS
        .lock()
        .ok()?
        .as_ref()?
        .get(&(provider.to_string(), session.to_string()))
        .cloned()
}

fn remember_session_key(provider: &str, session: &str, key: Option<String>) {
    if let Ok(mut guard) = SESSION_KEYS.lock() {
        let map = guard.get_or_insert_with(Default::default);
        match key {
            Some(key) => {
                map.insert((provider.to_string(), session.to_string()), key);
            }
            None => {
                map.remove(&(provider.to_string(), session.to_string()));
            }
        }
    }
}

/// One tick of following a CLI session from outside: `Ok(None)` when no such
/// session can be found any more (the follower stops), `Err` when its
/// transcript cannot be read. `seen` is the stamp of the previous tick; the
/// messages come back only when the stamp moved, so an idle session costs
/// one `stat`.
pub fn session_tail(
    env: &dyn Env,
    provider: &str,
    session: &str,
    seen: Option<&str>,
) -> Result<Option<SessionTail>, String> {
    let delegate = lookup(provider).ok_or_else(|| format!("No delegate adapter for {provider}"))?;
    let key = match remembered_session_key(provider, session) {
        Some(key) => key,
        None => {
            let Some(run) = find_run(env, provider, session) else {
                return Ok(None);
            };
            remember_session_key(provider, session, Some(run.path.clone()));
            run.path
        }
    };
    let path = std::path::Path::new(&key);
    let file_stamp = if delegate.run_key_is_path() {
        match std::fs::metadata(path) {
            Ok(meta) => Some(format!(
                "{}:{}",
                crate::file_memo::mtime_epoch(path),
                meta.len()
            )),
            Err(_) => {
                // Moved or deleted under us: forget the key so the next tick
                // looks the session up again, and report it gone for now.
                remember_session_key(provider, session, None);
                return Ok(None);
            }
        }
    } else {
        None
    };
    let stamp_epoch = delegate.parse_inputs_stamp(env);
    let parser = delegate.run_parser(env);
    let Some(run) = PARSED_RUNS.get_or_compute(path, stamp_epoch, |_| parser.parse(&key)) else {
        remember_session_key(provider, session, None);
        return Ok(None);
    };
    let stamp = file_stamp.unwrap_or_else(|| format!("{}:{}", run.updated_ms, run.message_count));
    // The parse is memoised on the file, so its `running` was judged against
    // the clock of the tick that parsed it. Judge it again now.
    let status = if run.status == "running"
        && runs::now_ms() - run.updated_ms >= runs::DELEGATE_RECENCY_MS
    {
        "done".to_string()
    } else {
        run.status.clone()
    };
    let messages = if seen == Some(stamp.as_str()) {
        None
    } else {
        Some(delegate.read_run(env, &key)?)
    };
    Ok(Some(SessionTail {
        stamp,
        status,
        messages,
    }))
}

pub(crate) fn normalize_path(path: &str) -> String {
    path.trim().trim_end_matches('/').to_string()
}

/// How many candidates a single page may parse and then discard as
/// not-this-workspace before the scan gives up.
///
/// `discover_runs_for_workspace` should have narrowed the set already, so misses
/// here are the cost of an adapter that couldn't answer cheaply. This bound is
/// what keeps that fallback from degenerating into "parse every log on disk":
/// a project with fewer runs than a page holds never satisfies the `limit`
/// break, so without a ceiling the loop walks the entire history — the exact
/// shape that froze the board on a newly-opened project.
const MAX_WORKSPACE_MISSES: usize = 128;

fn run_matches_workspace(run: &AgentRun, workspace_root: &str) -> bool {
    run.cwd
        .as_deref()
        .map(normalize_path)
        .is_some_and(|cwd| cwd == normalize_path(workspace_root))
}

/// Parsed runs remembered per transcript file (file_memo.rs). Mission Control
/// re-lists every 7.5 s and a page re-parses from candidate zero to honour
/// `offset`; with the memo both are a stat per candidate, and only a transcript
/// that moved since the last tick is read again. OpenCode keys are session ids,
/// not paths — the memo computes those uncached, exactly as before.
static PARSED_RUNS: crate::file_memo::FileMemo<Option<AgentRun>> =
    crate::file_memo::FileMemo::new();

fn list_runs_matching(
    env: &dyn Env,
    limit: usize,
    offset: usize,
    workspace_roots: &[&str],
    matches: Option<&dyn Fn(&AgentRun) -> bool>,
) -> Vec<AgentRun> {
    let roots: std::collections::HashSet<_> = workspace_roots.iter().map(|root| normalize_path(root)).collect();
    let stamps: Vec<u64> = ALL.iter().map(|d| d.parse_inputs_stamp(env)).collect();
    let mut candidates: Vec<(usize, RunCandidate)> = Vec::new();
    for (i, delegate) in ALL.iter().enumerate() {
        if !delegate.supports_session_import() {
            continue;
        }
        if roots.is_empty() {
            candidates.extend(delegate.discover_runs(env).into_iter().map(|candidate| (i, candidate)));
        } else {
            let mut seen = std::collections::HashSet::new();
            for root in &roots {
                for candidate in delegate.discover_runs_for_workspace(env, root) {
                    if seen.insert(candidate.key.clone()) {
                        candidates.push((i, candidate));
                    }
                }
            }
        }
    }
    candidates.sort_by(|(adapter_a, a), (adapter_b, b)| {
        b.mtime_ms.cmp(&a.mtime_ms)
            .then_with(|| adapter_a.cmp(adapter_b))
            .then_with(|| a.key.cmp(&b.key))
    });

    let mut parsers: Vec<Option<Box<dyn RunParser>>> = ALL.iter().map(|_| None).collect();
    let mut runs: Vec<AgentRun> = Vec::new();
    let mut matched = 0usize;
    let mut misses = 0usize;
    let hosted = hosted_sessions::all();
    for (i, c) in candidates {
        let Some(run) = PARSED_RUNS.get_or_compute(std::path::Path::new(&c.key), stamps[i], |_| {
            parsers[i]
                .get_or_insert_with(|| ALL[i].run_parser(env))
                .parse(&c.key)
        }) else {
            continue;
        };
        // Klide's own conversation is the row for this session already — or
        // for its parent, when this is one of that session's sub-agents.
        let hosted_id = |id: &String| hosted.contains(&(ALL[i].id().to_string(), id.clone()));
        if run.klide_hosted || hosted_id(&run.id) || run.parent_id.as_ref().is_some_and(hosted_id) {
            continue;
        }
        if !roots.is_empty() && !run.cwd.as_deref().map(normalize_path).is_some_and(|cwd| roots.contains(&cwd)) {
            misses += 1;
            if misses >= MAX_WORKSPACE_MISSES {
                break;
            }
            continue;
        }
        if matches.is_some_and(|predicate| !predicate(&run)) {
            continue;
        }
        if matched < offset {
            matched += 1;
            continue;
        }
        runs.push(run);
        matched += 1;
        if runs.len() >= limit {
            break;
        }
    }
    runs.sort_by_key(|r| std::cmp::Reverse(r.updated_ms));
    runs
}

pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    // The resume-flag matrix is the easiest thing in the app to break by
    // accident — three CLIs, three spellings. These tests pin the exact
    // command strings the PTY runs.

    #[test]
    fn session_lookup_resolves_timestamped_provider_files() {
        let home =
            std::env::temp_dir().join(format!("klide-session-lookup-{}", std::process::id()));
        let codex = home.join(".codex/sessions/2026/10/11");
        let omp = home.join(".omp/agent/sessions/--tmp-work--");
        std::fs::create_dir_all(&codex).unwrap();
        std::fs::create_dir_all(&omp).unwrap();
        std::fs::write(codex.join("rollout-2026-10-11T01-00-00-codex-id.jsonl"), r#"{"type":"session_meta","payload":{"id":"codex-id","cwd":"/tmp/work","timestamp":"2026-10-11T01:00:00Z"}}"#).unwrap();
        std::fs::write(omp.join("2026-10-11T01-00-00_omp-id.jsonl"), r#"{"type":"session","id":"omp-id","cwd":"/tmp/work","timestamp":"2026-10-11T01:00:00Z"}"#).unwrap();
        let env = home::test_env(&home);
        assert_eq!(find_run(&env, "codex", "codex-id").unwrap().id, "codex-id");
        assert_eq!(find_run(&env, "omp", "omp-id").unwrap().id, "omp-id");
        assert!(find_run(&env, "codex", "id").is_none());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn session_tail_reports_movement_and_settles_abandoned_turns() {
        let home = std::env::temp_dir().join(format!("klide-session-tail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let proj = home.join(".claude/projects/-tmp-work");
        std::fs::create_dir_all(&proj).unwrap();
        let log = proj.join("tail-id.jsonl");
        std::fs::write(&log, r#"{"type":"user","ts":1,"cwd":"/tmp/work","sessionId":"tail-id","message":{"content":"first ask"}}"#).unwrap();
        let env = home::test_env(&home);

        let first = session_tail(&env, "claude-code", "tail-id", None)
            .unwrap()
            .unwrap();
        assert_eq!(
            first.status, "running",
            "a fresh user turn with no answer yet is in flight"
        );
        assert_eq!(
            first.messages.as_ref().map(|m| m.len()),
            Some(1),
            "the first tick carries the transcript"
        );

        let quiet = session_tail(&env, "claude-code", "tail-id", Some(&first.stamp))
            .unwrap()
            .unwrap();
        assert_eq!(quiet.stamp, first.stamp);
        assert!(
            quiet.messages.is_none(),
            "an unchanged transcript sends no messages"
        );

        std::fs::OpenOptions::new().append(true).open(&log).unwrap()
            .write_all(b"\n{\"type\":\"assistant\",\"ts\":2,\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}").unwrap();
        let moved = session_tail(&env, "claude-code", "tail-id", Some(&first.stamp))
            .unwrap()
            .unwrap();
        assert_ne!(moved.stamp, first.stamp);
        assert_eq!(
            moved.messages.as_ref().map(|m| m.len()),
            Some(2),
            "a grown transcript comes back folded"
        );
        assert_eq!(moved.status, "done", "a plain answer closes the turn");

        std::fs::remove_file(&log).unwrap();
        assert!(
            session_tail(&env, "claude-code", "tail-id", Some(&moved.stamp))
                .unwrap()
                .is_none(),
            "a vanished session stops the follower"
        );
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_session_a_klide_conversation_continues_leaves_the_board_with_its_sub_agents() {
        let home = std::env::temp_dir().join(format!("klide-hosted-list-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let proj = home.join(".claude/projects/-tmp-work");
        std::fs::create_dir_all(proj.join("carried/subagents")).unwrap();
        let turn = r#"{"type":"user","cwd":"/tmp/work","message":{"content":"my own ask"}}"#;
        for log in [
            "carried.jsonl",
            "carried/subagents/agent-1.jsonl",
            "mine.jsonl",
        ] {
            std::fs::write(proj.join(log), turn).unwrap();
        }
        hosted_sessions::use_test_path(Some(home.join("hosted_sessions.jsonl")));
        hosted_sessions::record("claude-code", "carried");
        let env = home::test_env(&home);

        let ids: Vec<String> = list_runs(&env, 10, 0).into_iter().map(|r| r.id).collect();
        assert_eq!(
            ids,
            ["mine"],
            "the carried session and its sub-agent are Klide's conversation now"
        );
        assert!(
            find_run(&env, "claude-code", "carried").is_some(),
            "following it by id still works"
        );

        hosted_sessions::use_test_path(None);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn claude_dispatch_with_task_and_model() {
        let cmd =
            ClaudeCode.spawn_command(Some("fix the bug"), Some("claude-sonnet-4-6"), None, None);
        assert_eq!(cmd, "claude --model 'claude-sonnet-4-6' 'fix the bug'");
    }

    #[test]
    fn claude_effort_survives_launch_and_resume() {
        for level in ["low", "medium", "high", "xhigh", "max"] {
            assert_eq!(
                ClaudeCode.spawn_command(Some("task"), None, None, Some(level)),
                format!("claude --effort '{level}' 'task'")
            );
            assert_eq!(
                ClaudeCode.spawn_command(None, Some("sonnet"), Some("session"), Some(level)),
                format!("claude --resume 'session' --model 'sonnet' --effort '{level}'")
            );
        }
        for level in ["", "  ", "ultra", "high'; echo bad"] {
            assert_eq!(
                ClaudeCode.spawn_command(None, None, None, Some(level)),
                "claude"
            );
        }
    }

    #[test]
    fn claude_resume() {
        let cmd = ClaudeCode.spawn_command(None, None, Some("abc-123"), None);
        assert_eq!(cmd, "claude --resume 'abc-123'");
    }

    #[test]
    fn codex_dispatch_with_model() {
        let cmd = Codex.spawn_command(Some("write tests"), Some("gpt-5.4"), None, None);
        assert_eq!(cmd, "codex -m 'gpt-5.4' 'write tests'");
    }

    #[test]
    fn codex_takes_a_reasoning_effort() {
        // Codex has no effort flag: `-c key=value` overrides one config key
        // for this launch, which is how the picker's choice reaches the CLI
        // without rewriting the user's ~/.codex/config.toml.
        let cmd = Codex.spawn_command(Some("write tests"), Some("gpt-6-astra"), None, Some("high"));
        assert_eq!(
            cmd,
            "codex -m 'gpt-6-astra' -c model_reasoning_effort='high' 'write tests'"
        );
        // CLIs without a switch ignore stale per-model settings instead
        // of inventing an unsupported flag.
        for cmd in [
            OpenCode.spawn_command(Some("t"), None, None, Some("high")),
            Omp.spawn_command(Some("t"), None, None, Some("high")),
        ] {
            assert!(!cmd.contains("high"), "{cmd}");
        }
    }

    #[test]
    fn codex_resume_is_a_subcommand() {
        let cmd = Codex.spawn_command(None, None, Some("sess-9"), None);
        assert_eq!(cmd, "codex resume 'sess-9'");
    }

    #[test]
    fn opencode_task_gets_run_subcommand() {
        // Bare `opencode '<task>'` treats the arg as a project path and dies;
        // only `run` accepts a message.
        let cmd = OpenCode.spawn_command(Some("add a feature"), Some("minimax-m3"), None, None);
        assert_eq!(
            cmd,
            "opencode run --standalone -m 'minimax-m3' 'add a feature'"
        );
    }

    #[test]
    fn opencode_resume_skips_run_even_with_task() {
        // In resume mode the TUI must come up interactive — `run` would make
        // it one-shot. The task still lands as the first prompt.
        let cmd = OpenCode.spawn_command(Some("continue"), None, Some("oss-42"), None);
        assert_eq!(cmd, "opencode --standalone -s 'oss-42' --prompt 'continue'");
    }

    #[test]
    fn opencode_without_task_stays_bare_tui() {
        // `opencode run` with no message errors out — no task means no `run`.
        let cmd = OpenCode.spawn_command(None, None, None, None);
        assert_eq!(cmd, "opencode --standalone");
    }

    #[test]
    fn blank_values_are_treated_as_absent() {
        let cmd = ClaudeCode.spawn_command(Some("  "), Some(""), Some(" \t"), None);
        assert_eq!(cmd, "claude");
    }

    #[test]
    fn mission_commands_are_one_shot_and_keep_cli_flags_behind_adapters() {
        assert_eq!(
            ClaudeCode
                .mission_command(Some("fix the bug"), Some("claude-sonnet-4-6"))
                .unwrap(),
            "CLAUDE_CODE_ENTRYPOINT=klide claude -p --model 'claude-sonnet-4-6' --permission-mode acceptEdits --output-format text 'fix the bug'"
        );
        assert_eq!(
            Codex
                .mission_command(Some("fix the bug"), Some("gpt-5.4"))
                .unwrap(),
            "codex exec -m 'gpt-5.4' -s workspace-write --skip-git-repo-check --color never 'fix the bug'"
        );
        assert_eq!(
            OpenCode
                .mission_command(Some("fix the bug"), Some("opencode/minimax-m3"))
                .unwrap(),
            "opencode run --standalone -m 'opencode/minimax-m3' 'fix the bug'"
        );
        assert_eq!(
            Omp.mission_command(Some("fix the bug"), Some("default"))
                .unwrap(),
            "omp -p --auto-approve --mode text 'fix the bug'"
        );
    }

    #[test]
    fn default_model_sentinel_omits_the_model_flag() {
        // "default" means "the CLI's own configured default" — forcing a
        // --model here would override what the user set up in the CLI.
        let cmd = ClaudeCode.spawn_command(Some("fix the bug"), Some("default"), None, None);
        assert_eq!(cmd, "claude 'fix the bug'");
        let cmd = Codex.spawn_command(None, Some("Default"), None, None);
        assert_eq!(cmd, "codex");
    }

    #[test]
    fn task_with_single_quote_is_escaped() {
        let cmd = Codex.spawn_command(Some("don't break"), None, None, None);
        assert_eq!(cmd, "codex 'don'\\''t break'");
    }

    #[test]
    fn unknown_provider_has_no_adapter() {
        assert!(lookup("gemini-cli").is_none());
    }

    #[test]
    fn login_commands_per_cli() {
        // Same spirit as the resume matrix: these strings are surfaced to the
        // user verbatim and used to drive auth, so pin them.
        assert_eq!(
            ClaudeCode.login_commands(),
            vec![
                "claude auth login --claudeai",
                "claude auth login --console",
                "claude auth login --sso",
                "claude setup-token",
            ]
        );
        assert_eq!(
            Codex.login_commands(),
            vec![
                "codex login",
                "codex login --device-auth",
                "codex login --with-api-key",
                "codex login --with-access-token",
            ]
        );
        assert_eq!(OpenCode.login_commands(), vec!["opencode auth login"]);
        // omp has no login command — keys ride the shell environment; the
        // "login option" is launching the TUI itself (OpenCode's posture).
        assert_eq!(Omp.login_commands(), vec!["omp"]);
    }

    #[test]
    fn install_paths_cover_delegate_binaries() {
        let home = "/home/u";
        assert_eq!(
            ClaudeCode.install_paths(home),
            vec!["/home/u/.local/bin/claude"]
        );
        assert_eq!(
            OpenCode.install_paths(home),
            vec![
                "/home/u/.opencode/bin/opencode",
                "/home/u/.local/bin/opencode"
            ]
        );
        assert!(Codex
            .install_paths(home)
            .contains(&"/Applications/Codex.app/Contents/Resources/codex".to_string()));
    }

    #[test]
    fn frontend_catalog_matches_all() {
        // The frontend keeps its own copy of the delegate facts in
        // src/delegates.ts (a TypeScript union type and the module-level
        // label maps can't be produced from a runtime call into Rust). This
        // test is the seam that makes the two fail the build if they drift:
        // id, label, binary and the accounts flag, in registry order.
        let ts = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/delegates.ts"),
        )
        .expect("read src/delegates.ts");
        let start = ts.find("DELEGATES = [").expect("DELEGATES in delegates.ts");
        let close = ts[start..].find("] as const").expect("closing ] as const") + start;
        let quoted = |chunk: &str, key: &str| -> String {
            let at = chunk
                .find(&format!("{key}:"))
                .unwrap_or_else(|| panic!("{key} in {chunk}"));
            let rest = &chunk[at + key.len() + 1..];
            let q1 = rest.find('"').expect("opening quote") + 1;
            let q2 = rest[q1..].find('"').expect("closing quote") + q1;
            rest[q1..q2].to_string()
        };
        let frontend: Vec<DelegateFacts> = ts[start..close]
            .split('{')
            .skip(1)
            .map(|chunk| {
                let chunk = chunk.split('}').next().unwrap();
                let leak = |s: String| -> &'static str { Box::leak(s.into_boxed_str()) };
                DelegateFacts {
                    id: leak(quoted(chunk, "id")),
                    label: leak(quoted(chunk, "label")),
                    binary: leak(quoted(chunk, "binary")),
                    supports_accounts: chunk.contains("supportsAccounts: true"),
                }
            })
            .collect();
        assert_eq!(
            catalog(),
            frontend,
            "delegate::ALL and src/delegates.ts disagree — update both"
        );
    }

    #[test]
    fn list_runs_merges_sources_and_pages() {
        // One Claude session (file mtime ≈ now) and two OpenCode sessions
        // with ancient explicit timestamps — the board sorts them together,
        // newest first, and parses only the requested page.
        let home = std::env::temp_dir().join("klide-delegate-test-list-runs");
        let _ = std::fs::remove_dir_all(&home);
        let proj = home.join(".claude/projects/-tmp-proj");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(
            proj.join("c1.jsonl"),
            r#"{"type":"user","ts":1,"message":{"content":"claude run"}}"#,
        )
        .unwrap();
        let oc = home.join(".local/share/opencode");
        std::fs::create_dir_all(&oc).unwrap();
        let conn = rusqlite::Connection::open(oc.join("opencode.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, model TEXT, \
                 time_created INTEGER, time_updated INTEGER, parent_id TEXT, \
                 tokens_input INTEGER, tokens_output INTEGER, cost REAL, idle_outcome TEXT); \
             CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT); \
             INSERT INTO session_v2 VALUES ('oss-new', 'newer', '/tmp', '', 2000, 2000, NULL, 0, 0, 0, 'succeeded'); \
             INSERT INTO session_v2 VALUES ('oss-old', 'older', '/tmp', '', 1000, 1000, NULL, 0, 0, 0, 'succeeded');",
        )
        .unwrap();

        let env = home::test_env(&home);
        let page = list_runs(&env, 2, 0);
        assert_eq!(page.len(), 2);
        assert_eq!(page[0].source, "claude-code");
        assert_eq!(page[1].id, "oss-new");
        let rest = list_runs(&env, 10, 2);
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].id, "oss-old");
    }

    #[test]
    fn a_repeated_listing_parses_each_transcript_once() {
        let home = std::env::temp_dir().join("klide-delegate-test-run-memo");
        let _ = std::fs::remove_dir_all(&home);
        let proj = home.join(".claude/projects/-tmp-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let log = proj.join("c1.jsonl");
        std::fs::write(
            &log,
            r#"{"type":"user","ts":1,"message":{"content":"claude run"}}"#,
        )
        .unwrap();
        let env = home::test_env(&home);

        let first = list_runs(&env, 10, 0);
        assert_eq!(first.len(), 1);
        let again = list_runs(&env, 10, 0);
        assert_eq!(again.len(), 1);
        assert_eq!(
            PARSED_RUNS.computes_for(&log),
            1,
            "an unchanged transcript is parsed once across listings"
        );

        // The session continues: the file grows, and the next listing sees it.
        std::thread::sleep(std::time::Duration::from_millis(20));
        let mut text = std::fs::read_to_string(&log).unwrap();
        text.push_str("\n{\"type\":\"assistant\",\"ts\":2,\"message\":{\"content\":\"done\"}}");
        std::fs::write(&log, text).unwrap();
        let grown = list_runs(&env, 10, 0);
        assert_eq!(
            PARSED_RUNS.computes_for(&log),
            2,
            "a changed transcript is parsed again"
        );
        assert!(grown[0].message_count > first[0].message_count);
    }

    #[test]
    fn list_runs_for_workspace_pages_after_filtering() {
        let home = std::env::temp_dir().join("klide-delegate-test-scoped-runs");
        let workspace = std::env::temp_dir().join("klide-delegate-test-scoped-workspace");
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&workspace);
        std::fs::create_dir_all(&workspace).unwrap();

        let proj = home.join(".claude/projects/-tmp-klide-delegate-test-scoped-workspace");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(
            proj.join("c-scoped.jsonl"),
            format!(
                r#"{{"type":"user","ts":1,"cwd":"{}","message":{{"content":"scoped claude run"}}}}"#,
                workspace.to_string_lossy()
            ),
        )
        .unwrap();

        let oc = home.join(".local/share/opencode");
        std::fs::create_dir_all(&oc).unwrap();
        let conn = rusqlite::Connection::open(oc.join("opencode.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, model TEXT, \
                 time_created INTEGER, time_updated INTEGER, parent_id TEXT, \
                 tokens_input INTEGER, tokens_output INTEGER, cost REAL, idle_outcome TEXT); \
             CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);",
        )
        .unwrap();
        for i in 0..25 {
            conn.execute(
                "INSERT INTO session_v2 VALUES (?1, ?2, '/tmp/not-kide', '', ?3, ?3, NULL, 0, 0, 0, 'succeeded')",
                (
                    format!("oss-{i}"),
                    format!("other {i}"),
                    2_000_000_000_000i64 - i,
                ),
            )
            .unwrap();
        }

        let env = home::test_env(&home);
        let global_first_page = list_runs(&env, 20, 0);
        assert!(
            global_first_page.iter().all(|r| r.source != "claude-code"),
            "the old global-first page would miss the KIDE Claude run"
        );

        let by_provider = list_runs_filtered(&env, 1, None, &|r| r.source == "claude-code");
        assert_eq!(by_provider.len(), 1);
        assert_eq!(by_provider[0].id, "c-scoped");
        let by_topic = list_runs_filtered(&env, 1, None, &|r| r.title.contains("scoped claude"));
        assert_eq!(by_topic.len(), 1);
        assert_eq!(by_topic[0].id, "c-scoped");

        let scoped = list_runs_for_workspace(&env, 20, 0, workspace.to_str().unwrap());
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].id, "c-scoped");
        assert_eq!(scoped[0].source, "claude-code");
        assert_eq!(scoped[0].cwd.as_deref(), workspace.to_str());

        let attempt = format!("{}-worktrees/mission-attempt", workspace.display());
        conn.execute(
            "INSERT INTO session_v2 VALUES ('mission-worker', 'Mission OpenCode worker', ?1, '', 3000, 4000, NULL, 0, 0, 0, 'succeeded')",
            [&attempt],
        ).unwrap();
        let scopes = [workspace.to_str().unwrap(), attempt.as_str(), attempt.as_str()];
        let mission_scope = list_runs_in_workspaces(&env, 20, 0, &scopes);
        assert!(mission_scope.iter().any(|run| run.id == "c-scoped"));
        assert_eq!(mission_scope.iter().filter(|run| run.id == "mission-worker").count(), 1);
        assert_eq!(mission_scope.len(), 2);

        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&workspace);
    }

    /// The bug this pins: matching a workspace used to require a *full parse* of
    /// every candidate, because `cwd` only appears after parsing. A project with
    /// fewer runs than a page holds never satisfies the `limit` break, so opening
    /// the board on a fresh project walked the entire on-disk history — hundreds
    /// of megabytes — to find nothing. Narrowing at discovery is what fixes it.
    #[test]
    fn workspace_discovery_narrows_before_parsing() {
        let home = std::env::temp_dir().join("klide-delegate-test-narrowing");
        let workspace = std::env::temp_dir().join("klide-delegate-test-narrow-ws");
        let _ = std::fs::remove_dir_all(&home);
        let proj = home.join(".claude/projects/-tmp-narrow");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(
            proj.join("mine.jsonl"),
            format!(
                r#"{{"type":"user","ts":1,"cwd":"{}","message":{{"content":"mine"}}}}"#,
                workspace.to_string_lossy()
            ),
        )
        .unwrap();
        for i in 0..50 {
            std::fs::write(
                proj.join(format!("other-{i}.jsonl")),
                r#"{"type":"user","ts":1,"cwd":"/tmp/some-other-project","message":{"content":"x"}}"#,
            )
            .unwrap();
        }

        let env = home::test_env(&home);
        assert_eq!(ClaudeCode.discover_runs(&env).len(), 51);
        let narrowed = ClaudeCode.discover_runs_for_workspace(&env, workspace.to_str().unwrap());
        assert_eq!(
            narrowed.len(),
            1,
            "the 50 other-project transcripts must be dropped before anyone parses them"
        );
        assert!(narrowed[0].key.ends_with("mine.jsonl"));

        let _ = std::fs::remove_dir_all(&home);
    }

    /// The narrowing contract is one-sided on purpose: a candidate whose cwd
    /// isn't cheaply readable must survive, or a run silently vanishes from the
    /// board. Over-including only costs one parse.
    #[test]
    fn narrowing_keeps_candidates_whose_cwd_is_not_cheaply_readable() {
        let home = std::env::temp_dir().join("klide-delegate-test-narrow-unknown");
        let _ = std::fs::remove_dir_all(&home);
        let proj = home.join(".claude/projects/-tmp-unknown");
        std::fs::create_dir_all(&proj).unwrap();
        // No cwd anywhere in the head — the pre-filter can't judge this one.
        std::fs::write(
            proj.join("headless.jsonl"),
            "{\"type\":\"summary\"}\n{\"type\":\"user\",\"message\":{\"content\":\"hi\"}}\n",
        )
        .unwrap();
        // cwd present but JSON-escaped — we refuse to decode escapes by hand.
        std::fs::write(
            proj.join("escaped.jsonl"),
            r#"{"type":"user","cwd":"/tmp/od\\d","message":{"content":"hi"}}"#,
        )
        .unwrap();

        let kept = ClaudeCode.discover_runs_for_workspace(&home::test_env(&home), "/tmp/anything");
        assert_eq!(kept.len(), 2, "unknown cwd must not exclude a candidate");

        let _ = std::fs::remove_dir_all(&home);
    }

    /// OpenCode stores the workspace as a column, so it narrows in SQL. A
    /// NULL directory is excluded — the reader cannot parse such a row
    /// anyway, so keeping it would only waste a parse.
    #[test]
    fn opencode_narrows_in_sql() {
        let home = std::env::temp_dir().join("klide-delegate-test-oc-narrow");
        let _ = std::fs::remove_dir_all(&home);
        let oc = home.join(".local/share/opencode");
        std::fs::create_dir_all(&oc).unwrap();
        let conn = rusqlite::Connection::open(oc.join("opencode.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, model TEXT, \
                 time_created INTEGER, time_updated INTEGER, parent_id TEXT, \
                 tokens_input INTEGER, tokens_output INTEGER, cost REAL, idle_outcome TEXT); \
             CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT); \
             INSERT INTO session_v2 VALUES ('oss-mine', 'mine', '/tmp/ws', '', 3000, 3000, NULL, 0, 0, 0, 'succeeded'); \
             INSERT INTO session_v2 VALUES ('oss-slash', 'mine', '/tmp/ws/', '', 2500, 2500, NULL, 0, 0, 0, 'succeeded'); \
             INSERT INTO session_v2 VALUES ('oss-other', 'other', '/tmp/elsewhere', '', 2000, 2000, NULL, 0, 0, 0, 'succeeded'); \
             INSERT INTO session_v2 VALUES ('oss-null', 'unknown', NULL, '', 1000, 1000, NULL, 0, 0, 0, 'succeeded');",
        )
        .unwrap();

        let mut ids: Vec<String> = OpenCode
            .discover_runs_for_workspace(&home::test_env(&home), "/tmp/ws")
            .into_iter()
            .map(|c| c.key)
            .collect();
        ids.sort();
        assert_eq!(ids, vec!["oss-mine", "oss-slash"]);

        let _ = std::fs::remove_dir_all(&home);
    }

    /// The backstop, stated as behaviour: once a page has parsed and discarded
    /// `MAX_WORKSPACE_MISSES` candidates it stops rather than walking the rest of
    /// the history. This *can* truncate a page — that is the accepted trade for
    /// never freezing the board when an adapter can't narrow cheaply.
    #[test]
    fn workspace_scan_stops_after_too_many_misses() {
        let home = std::env::temp_dir().join("klide-delegate-test-miss-ceiling");
        let _ = std::fs::remove_dir_all(&home);
        let proj = home.join(".claude/projects/-tmp-misses");
        std::fs::create_dir_all(&proj).unwrap();
        // Each decoy hides its cwd from the pre-filter, so it survives narrowing
        // and is only rejected after a full parse — a miss.
        let decoys = MAX_WORKSPACE_MISSES + 20;
        for i in 0..decoys {
            std::fs::write(
                proj.join(format!("decoy-{i:04}.jsonl")),
                "{\"type\":\"user\",\"message\":{\"content\":\"no cwd here\"}}\n",
            )
            .unwrap();
        }

        let scoped = list_runs_for_workspace(&home::test_env(&home), 20, 0, "/tmp/never-matches");
        assert!(scoped.is_empty());

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn opencode_session_id_from_startup_output() {
        let out = "booting...\nUsing session: oss-abc-123\n";
        assert_eq!(
            OpenCode.extract_session_id(out).as_deref(),
            Some("oss-abc-123")
        );
    }

    #[test]
    fn other_delegates_announce_no_session_id() {
        let out = "Using session: oss-abc-123\n";
        assert_eq!(ClaudeCode.extract_session_id(out), None);
        assert_eq!(Codex.extract_session_id(out), None);
    }
}
