//! Errors a Run's own edits caused, handed back before it may say "done".
//!
//! When the model claims to be finished, the TypeScript and JavaScript files
//! it edited, and the files that import them, are put to the project's own
//! TypeScript (`lsp.rs`). Whatever was already wrong before the Run touched
//! anything is subtracted, so the model only hears about what it broke. Asked
//! once at the end and not after each edit: halfway through a rename every
//! file is wrong.
//!
//! The server is a private one, started for the check and stopped after it,
//! in a trusted folder only, and in the command sandbox when that is on: a
//! Run can write to `node_modules`, and nobody read what it put there.
//!
//! No answer (no TypeScript, a timeout, a crash) means no opinion. The check
//! never fails a Run.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::checkpoints;
use crate::lsp::{self, LspEvent};

/// How many times a Run is sent back to fix what it broke.
pub(super) const MAX_ROUNDS: usize = 2;
/// The whole check, server start included.
const TIME_LIMIT: Duration = Duration::from_secs(60);
/// Files that import an edited one, at most: a hub module has hundreds.
const MAX_DEPENDENTS: usize = 60;
/// Errors listed for the model; one broken type can cause hundreds.
const MAX_LISTED: usize = 20;
const EXTENSIONS: [&str; 8] = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct Problem {
    path: String,
    code: String,
    message: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Found {
    problem: Problem,
    line: u64,
}

impl std::fmt::Display for Found {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Problem { path, code, message } = &self.problem;
        write!(f, "{path}:{} — {message} ({code})", self.line)
    }
}

/// One edited file: its path in the workspace and what it held before the
/// Run (`None`: the Run created it).
struct Touched {
    path: String,
    before: Option<String>,
}

/// The check across one turn's "done" claims.
pub(super) struct Gate {
    started: i64,
    /// The edits the last check covered: how many, and when the newest was.
    checked: (usize, i64),
    rounds: usize,
    left: Vec<Found>,
}

pub(super) enum Verdict {
    /// Send the Run back: a line for the person, a message for the model.
    Fix { marker: String, message: String },
    /// Let it end, saying what is still broken, if anything.
    Finish { remaining: Option<String> },
}

impl Gate {
    pub(super) fn new(now: i64) -> Self {
        Gate { started: now, checked: (0, 0), rounds: 0, left: Vec::new() }
    }

    /// Judge a "done". `can_fix`: the Run still has a turn with tools.
    pub(super) async fn judge(
        &mut self,
        root: &str,
        runs_dir: &Path,
        run_id: &str,
        can_fix: bool,
        cancel: &CancellationToken,
    ) -> Verdict {
        let (folder, runs, id) = (PathBuf::from(root), runs_dir.to_path_buf(), run_id.to_string());
        let (started, checked, token) = (self.started, self.checked, cancel.clone());
        let answer = crate::blocking::run(move || {
            let mut entries = checkpoints::list_checkpoints_at(&runs, &id)?;
            entries.retain(|e| e.ts >= started && e.binary.is_none() && Path::new(&e.workspace_root) == folder);
            // Newest first: nothing edited since the last check, nothing to ask.
            let edits = (entries.len(), entries.first().map_or(0, |e| e.ts));
            if entries.is_empty() || edits == checked {
                return Ok(None);
            }
            Ok(Some((edits, new_errors(&folder, touched(entries), &token))))
        })
        .await;
        let (mut fresh, mut unanswered) = (false, false);
        if let Ok(Some((edits, found))) = answer {
            self.checked = edits;
            match found {
                Some(found) => (self.left, fresh) = (found, true),
                // What the last answer said may or may not still hold.
                None => unanswered = true,
            }
        }
        if self.left.is_empty() {
            return Verdict::Finish { remaining: None };
        }
        let count = match self.left.len() {
            1 => "1 new error".to_string(),
            n => format!("{n} new errors"),
        };
        if unanswered {
            let first = &self.left[0];
            return Verdict::Finish {
                remaining: Some(format!("Couldn't check the last edits. Before them, {count} left: {first}")),
            };
        }
        // Answering again without another edit is the model's answer.
        if fresh && can_fix && self.rounds < MAX_ROUNDS {
            self.rounds += 1;
            let marker = format!("{count} after these edits, going back to fix");
            return Verdict::Fix { marker, message: feedback(&self.left) };
        }
        Verdict::Finish { remaining: Some(format!("{count} left after these edits: {}", self.left[0])) }
    }
}

fn feedback(found: &[Found]) -> String {
    let mut out = String::from(
        "Klide checked the files you edited and the files that import them. These errors were not there before your edits:\n",
    );
    for error in found.iter().take(MAX_LISTED) {
        out.push_str(&format!("- {error}\n"));
    }
    if found.len() > MAX_LISTED {
        out.push_str(&format!("- … and {} more\n", found.len() - MAX_LISTED));
    }
    out.push_str("Fix them, then finish your answer. If one cannot or should not be fixed, leave it and say why.");
    out
}

fn is_script(path: &str) -> bool {
    Path::new(path).extension().and_then(|e| e.to_str()).is_some_and(|e| EXTENSIONS.contains(&e))
}

/// The files edited, each with what it held before its first edit.
fn touched(newest_first: Vec<checkpoints::CheckpointEntry>) -> Vec<Touched> {
    let mut first: HashMap<String, Option<String>> = HashMap::new();
    for entry in newest_first.into_iter().filter(|e| is_script(&e.path)) {
        first.insert(entry.path, (!entry.is_create).then_some(entry.old_content));
    }
    let mut files: Vec<Touched> = first.into_iter().map(|(path, before)| Touched { path, before }).collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// Tests stand in for the server with a marker file, so the loop's side runs
/// on machines without Node: a file "has an error" while it says BROKEN, and
/// one that says SILENT gets no answer.
#[cfg(test)]
fn new_errors(root: &Path, touched: Vec<Touched>, _cancel: &CancellationToken) -> Option<Vec<Found>> {
    let says = |t: &Touched, word: &str| std::fs::read_to_string(root.join(&t.path)).is_ok_and(|text| text.contains(word));
    let answers = root.join(".test-edit-errors").exists() && !touched.iter().any(|t| says(t, "SILENT"));
    answers.then(|| {
        touched
            .into_iter()
            .filter(|t| says(t, "BROKEN"))
            .map(|t| Found {
                problem: Problem { path: t.path, code: "TS1".into(), message: "Broken".into() },
                line: 1,
            })
            .collect()
    })
}

#[cfg(not(test))]
fn new_errors(root: &Path, touched: Vec<Touched>, cancel: &CancellationToken) -> Option<Vec<Found>> {
    if touched.is_empty() || !crate::workspace_trust::is_trusted(root) {
        return None;
    }
    check(root, touched, cancel).map_err(|e| eprintln!("[klide] edit check skipped: {e}")).ok()
}

/// A file as the server is told about it.
struct Document {
    rel: String,
    path: PathBuf,
    now: String,
    /// What it held before the Run; same as `now` for a file only imported.
    before: Option<String>,
}

fn check(root: &Path, touched: Vec<Touched>, cancel: &CancellationToken) -> Result<Vec<Found>, String> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let mut documents: Vec<Document> = touched
        .into_iter()
        .filter_map(|t| {
            let path = root.join(&t.path);
            // Gone again since, or back to what it was: nothing to ask.
            let now = std::fs::read_to_string(&path).ok()?;
            (t.before.as_ref() != Some(&now)).then_some(Document { rel: t.path, path, now, before: t.before })
        })
        .collect();
    let Some(first) = documents.first().map(|d| d.path.clone()) else { return Ok(vec![]) };
    documents.extend(dependents(&root, &documents));

    let mut server = Server::start(&root, &first, cancel)?;
    for document in &documents {
        server.open(document, &document.now)?;
    }
    // A file outside every tsconfig is judged by made-up options.
    let mut judged = Vec::new();
    for document in documents {
        if server.in_project(&document.path)? {
            judged.push(document);
        }
    }
    let after = server.errors(&judged)?;
    if after.is_empty() {
        return Ok(vec![]);
    }
    // Something is wrong now. What was wrong before the Run is not its doing.
    for document in judged.iter().filter(|d| d.before.as_ref() != Some(&d.now)) {
        match &document.before {
            Some(before) => server.change(document, before)?,
            None => server.close(document)?,
        }
    }
    judged.retain(|d| d.before.is_some());
    let before = server.errors(&judged)?;
    Ok(subtract(after, before))
}

/// `after` without what `before` already had, however far its line moved.
fn subtract(after: Vec<Found>, before: Vec<Found>) -> Vec<Found> {
    let mut known: HashMap<Problem, usize> = HashMap::new();
    for found in before {
        *known.entry(found.problem).or_default() += 1;
    }
    after
        .into_iter()
        .filter(|found| match known.get_mut(&found.problem) {
            Some(left) if *left > 0 => {
                *left -= 1;
                false
            }
            _ => true,
        })
        .collect()
}

// ---- who imports an edited file --------------------------------------------

/// The name an import ends in: `panelLayout` for `src/panelLayout.ts`, the
/// folder's for an `index` file.
fn module_name(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let stem = stem.strip_suffix(".d").unwrap_or(stem);
    if stem == "index" {
        return Some(path.parent()?.file_name()?.to_str()?.to_string());
    }
    Some(stem.to_string())
}

/// Whether `text` imports a module called one of `names`. By name only: a
/// namesake costs one more file to check, never a wrong error.
fn imports_any(text: &str, names: &HashSet<String>) -> bool {
    text.lines()
        .filter(|line| ["from", "import", "require"].iter().any(|word| line.contains(word)))
        .flat_map(|line| line.split(['"', '\'', '`']).skip(1).step_by(2))
        .filter(|specifier| specifier.contains('/'))
        .filter_map(|specifier| specifier.rsplit('/').next())
        .any(|last| {
            let bare = last.rsplit_once('.').filter(|(_, e)| EXTENSIONS.contains(e)).map_or(last, |(name, _)| name);
            names.contains(bare)
        })
}

fn dependents(root: &Path, edited: &[Document]) -> Vec<Document> {
    let names: HashSet<String> = edited.iter().filter_map(|d| module_name(&d.path)).collect();
    let known: HashSet<&str> = edited.iter().map(|d| d.rel.as_str()).collect();
    // git's list leaves out what the project ignores (builds, other worktrees).
    let listed = super::tools::git_output(root, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .map(|out| out.split('\0').map(str::to_string).collect::<Vec<_>>())
        .unwrap_or_else(|_| {
            let mut files = Vec::new();
            super::tools::walk_files(root, root, &mut files);
            files.iter().filter_map(|p| Some(p.strip_prefix(root).ok()?.to_string_lossy().into_owned())).collect()
        });
    listed
        .into_iter()
        .filter(|rel| is_script(rel) && !known.contains(rel.as_str()))
        .filter_map(|rel| {
            let path = root.join(&rel);
            let now = std::fs::read_to_string(&path).ok()?;
            imports_any(&now, &names).then(|| Document { rel, path, before: Some(now.clone()), now })
        })
        .take(MAX_DEPENDENTS)
        .collect()
}

// ---- the server ------------------------------------------------------------

struct Server<'a> {
    id: u64,
    events: mpsc::Receiver<LspEvent>,
    cancel: &'a CancellationToken,
    deadline: Instant,
    requests: i64,
    version: i64,
    /// TypeScript 7 answers `textDocument/diagnostic`; before it, the wrapper
    /// passes the question on to tsserver.
    pulls: bool,
}

impl Drop for Server<'_> {
    fn drop(&mut self) {
        lsp::stop(self.id);
    }
}

fn uri(path: &Path) -> Result<String, String> {
    tauri::Url::from_file_path(path).map(String::from).map_err(|_| format!("Not a file path: {}", path.display()))
}

impl<'a> Server<'a> {
    fn start(root: &Path, file: &Path, cancel: &'a CancellationToken) -> Result<Self, String> {
        let (tx, events) = mpsc::channel();
        let sandbox = super::sandbox::active().then(|| super::sandbox::Sandbox::for_workspace(root));
        let (id, options) = lsp::start_private(root, file, sandbox.as_ref(), move |event| drop(tx.send(event)))?;
        let deadline = Instant::now() + TIME_LIMIT;
        let mut server = Server { id, events, cancel, deadline, requests: 0, version: 1, pulls: false };
        let root = uri(root)?;
        let hello = server.request(
            "initialize",
            json!({
                "processId": std::process::id(),
                "clientInfo": { "name": "Klide" },
                "rootUri": root,
                "workspaceFolders": [{ "uri": root, "name": "workspace" }],
                "capabilities": {
                    "general": { "positionEncodings": ["utf-16"] },
                    "workspace": { "configuration": true, "workspaceFolders": true },
                    "textDocument": { "diagnostic": {} },
                },
                "initializationOptions": options,
            }),
        )?;
        server.pulls = !hello["capabilities"]["diagnosticProvider"].is_null();
        server.notify("initialized", json!({}))?;
        Ok(server)
    }

    fn post(&self, mut message: Value) -> Result<(), String> {
        message["jsonrpc"] = json!("2.0");
        lsp::send(self.id, &[message.to_string()])
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.post(json!({ "method": method, "params": params }))
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.requests += 1;
        let id = self.requests;
        self.post(json!({ "id": id, "method": method, "params": params }))?;
        loop {
            if self.cancel.is_cancelled() {
                return Err("the run was stopped".into());
            }
            if Instant::now() >= self.deadline {
                return Err(format!("{method} took too long"));
            }
            let body = match self.events.recv_timeout(Duration::from_millis(200)) {
                Ok(LspEvent::Message { body }) => body,
                Ok(LspEvent::Exit { detail }) => return Err(format!("the server stopped: {detail}")),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(e) => return Err(e.to_string()),
            };
            let message: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
            if message["method"].is_string() {
                // The server asking Klide something; it has nothing to add.
                if !message["id"].is_null() {
                    let result = match message["params"]["items"].as_array() {
                        Some(items) if message["method"] == "workspace/configuration" => json!(vec![Value::Null; items.len()]),
                        _ => Value::Null,
                    };
                    self.post(json!({ "id": message["id"], "result": result }))?;
                }
            } else if message["id"] == id {
                return match message.get("error").filter(|e| !e.is_null()) {
                    Some(error) => Err(format!("{method}: {}", error["message"].as_str().unwrap_or("failed"))),
                    None => Ok(message["result"].clone()),
                };
            }
        }
    }

    fn open(&self, document: &Document, text: &str) -> Result<(), String> {
        let language = match document.path.extension().and_then(|e| e.to_str()) {
            Some("tsx") => "typescriptreact",
            Some("jsx") => "javascriptreact",
            Some("js" | "mjs" | "cjs") => "javascript",
            _ => "typescript",
        };
        self.notify("textDocument/didOpen", json!({ "textDocument": {
            "uri": uri(&document.path)?, "languageId": language, "version": self.version, "text": text,
        }}))
    }

    fn change(&mut self, document: &Document, text: &str) -> Result<(), String> {
        self.version += 1;
        self.notify("textDocument/didChange", json!({
            "textDocument": { "uri": uri(&document.path)?, "version": self.version },
            "contentChanges": [{ "text": text }],
        }))
    }

    fn close(&self, document: &Document) -> Result<(), String> {
        self.notify("textDocument/didClose", json!({ "textDocument": { "uri": uri(&document.path)? } }))
    }

    /// Ask tsserver itself, through the wrapper that drives it.
    fn tsserver(&mut self, command: &str, path: &Path) -> Result<Value, String> {
        let answer = self.request("workspace/executeCommand", json!({
            "command": "typescript.tsserverRequest",
            "arguments": [command, { "file": path, "needFileNameList": false }],
        }))?;
        match answer.get("body") {
            Some(body) => Ok(body.clone()),
            None => Err(format!("{command}: no answer")),
        }
    }

    /// Whether a tsconfig covers this file.
    fn in_project(&mut self, path: &Path) -> Result<bool, String> {
        let config = if self.pulls {
            let info = self.request("custom/projectInfo", json!({ "textDocument": { "uri": uri(path)? } }))?;
            info["configFilePath"].clone()
        } else {
            self.tsserver("projectInfo", path)?["configFileName"].clone()
        };
        // Without one, both name a project that is no file.
        Ok(config.as_str().is_some_and(|name| Path::new(name).is_file()))
    }

    fn errors(&mut self, documents: &[Document]) -> Result<Vec<Found>, String> {
        let mut found = Vec::new();
        for document in documents {
            let mut add = |code: &Value, message: &Value, line: u64| {
                let message = message.as_str().unwrap_or("Unknown error");
                found.push(Found {
                    problem: Problem {
                        path: document.rel.clone(),
                        code: format!("TS{}", code.as_str().map_or_else(|| code.to_string(), str::to_string)),
                        message: message.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(400).collect(),
                    },
                    line,
                });
            };
            if self.pulls {
                let report = self.request("textDocument/diagnostic", json!({ "textDocument": { "uri": uri(&document.path)? } }))?;
                for item in report["items"].as_array().into_iter().flatten().filter(|i| i["severity"] == 1) {
                    add(&item["code"], &item["message"], item["range"]["start"]["line"].as_u64().unwrap_or(0) + 1);
                }
                continue;
            }
            for command in ["syntacticDiagnosticsSync", "semanticDiagnosticsSync"] {
                let items = self.tsserver(command, &document.path)?;
                for item in items.as_array().into_iter().flatten().filter(|i| i["category"] == "error") {
                    add(&item["code"], &item["text"], item["start"]["line"].as_u64().unwrap_or(1));
                }
            }
        }
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(path: &str, message: &str, line: u64) -> Found {
        Found { problem: Problem { path: path.into(), code: "TS1".into(), message: message.into() }, line }
    }

    #[test]
    fn errors_that_were_there_before_are_not_the_runs() {
        let before = vec![found("a.ts", "old", 3), found("a.ts", "twice", 4)];
        let after = vec![found("a.ts", "old", 9), found("a.ts", "twice", 4), found("a.ts", "twice", 8), found("b.ts", "old", 1)];
        assert_eq!(subtract(after, before), vec![found("a.ts", "twice", 8), found("b.ts", "old", 1)]);
    }

    #[test]
    fn importers_are_found_by_the_name_they_import() {
        let names: HashSet<String> = ["layout", "ui"].map(String::from).into();
        assert_eq!(module_name(Path::new("src/layout.ts")).as_deref(), Some("layout"));
        assert_eq!(module_name(Path::new("src/ui/index.tsx")).as_deref(), Some("ui"));
        for line in [
            "import { a } from \"./layout\";",
            "} from '@/lib/layout.js'",
            "const x = require('../ui')",
            "const x = await import(`./layout.ts`)",
        ] {
            assert!(imports_any(line, &names), "{line}");
        }
        for line in ["import x from \"layout\";", "const s = \"./layout\";", "import x from './layout.css';", "// from layout"] {
            assert!(!imports_any(line, &names), "{line}");
        }
    }

    #[test]
    fn the_first_edit_holds_the_original() {
        let entry = |path: &str, old: &str, create: bool, ts: i64| checkpoints::CheckpointEntry {
            binary: None, tool_call_id: ts.to_string(), path: path.into(), old_content: old.into(),
            new_content: String::new(), is_create: create, workspace_root: "/".into(), ts,
        };
        let files = touched(vec![
            entry("a.ts", "second", false, 3), entry("new.ts", "draft", false, 2),
            entry("notes.md", "", false, 2), entry("new.ts", "", true, 1), entry("a.ts", "first", false, 1),
        ]);
        let files: Vec<_> = files.iter().map(|t| (t.path.as_str(), t.before.as_deref())).collect();
        assert_eq!(files, [("a.ts", Some("first")), ("new.ts", None)]);
    }

    #[cfg(unix)]
    #[test]
    fn real_typescript_reports_only_what_the_edit_broke() {
        reports_only_what_the_edit_broke("typescript");
    }

    /// Many projects still have it, and it answers through another protocol.
    #[cfg(unix)]
    #[test]
    fn real_typescript_5_reports_only_what_the_edit_broke() {
        reports_only_what_the_edit_broke("klide-typescript-5/node_modules/typescript");
    }

    /// A real TypeScript from this repo's `node_modules`, in the real sandbox.
    /// Needs Node and the installed package, like the feature does.
    #[cfg(unix)]
    fn reports_only_what_the_edit_broke(package: &str) {
        let name = package.replace('/', "-");
        let package = Path::new(env!("CARGO_MANIFEST_DIR")).join("../node_modules").join(package);
        let Ok(package) = package.canonicalize() else { return };
        if std::process::Command::new("node").arg("--version").output().is_err() {
            return;
        }
        let root = std::env::temp_dir().join(format!("klide edit errors-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        // The packages beside it too: TypeScript 7's compiler is one of them.
        std::os::unix::fs::symlink(&package, root.join("node_modules/typescript")).unwrap();
        let write = |path: &str, text: &str| std::fs::write(root.join(path), text).unwrap();
        write("tsconfig.json", r#"{"compilerOptions":{"strict":true,"module":"esnext","moduleResolution":"bundler","types":[]},"include":["src"]}"#);
        write("src/caller.ts", "import { area } from './shape';\nexport const old: number = 'was wrong already';\nexport const a = area(1, 2);\n");
        write("outside.ts", "import { area } from './src/shape';\narea();\n");
        let original = "export function area(w: number, h: number) { return w * h; }\n";
        let run = |now: &str| {
            write("src/shape.ts", now);
            let edits = vec![
                Touched { path: "src/shape.ts".into(), before: Some(original.into()) },
                Touched { path: "src/fresh.ts".into(), before: None },
            ];
            check(&root, edits, &CancellationToken::new()).unwrap()
        };
        write("src/fresh.ts", "export const n: number = 1;\n");
        assert_eq!(run("export function area(w: number, h: number) { return h * w; }\n"), vec![], "old errors are not reported");

        write("src/fresh.ts", "export const n: number = 'text';\n");
        let mut broken = run("export function area(w: number) { return w * w; }\n");
        broken.sort_by(|a, b| a.problem.path.cmp(&b.problem.path));
        let seen: Vec<_> = broken.iter().map(|f| (f.problem.path.as_str(), f.problem.code.as_str(), f.line)).collect();
        assert_eq!(seen, [("src/caller.ts", "TS2554", 3), ("src/fresh.ts", "TS2322", 1)], "{broken:?}");
        let _ = std::fs::remove_dir_all(root);
    }
}
