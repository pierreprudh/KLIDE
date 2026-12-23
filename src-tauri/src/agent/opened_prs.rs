//! Which pull requests a conversation opened, read from its transcript.
//!
//! Two questions, asked of each tool call and its result: did it run
//! `gh pr create` (or a GitHub connector's create call), and which link did
//! that print. Mentioning the command, in a search or a file, opens nothing.

use std::collections::HashMap;

use super::types::AgentEvent;
use crate::git::outcomes::is_pr_url;

/// How the result of a pending call names the PR.
enum Opens {
    Command,
    Connector,
}

/// The pull requests a conversation opened, whichever agent ran it, first
/// opened first.
pub(super) fn opened_pull_requests(events: &[AgentEvent]) -> Vec<String> {
    let mut pending: HashMap<&str, Opens> = HashMap::new();
    let mut urls: Vec<String> = Vec::new();
    for event in events {
        let (id, content) = match event {
            AgentEvent::ToolCallStarted { tool_call_id, name, input, .. }
            | AgentEvent::ObservedToolCall { tool_call_id, name, input, .. } => {
                if name.contains("create_pull_request") {
                    pending.insert(tool_call_id, Opens::Connector);
                } else if input_runs_pr_create(input) {
                    pending.insert(tool_call_id, Opens::Command);
                }
                continue;
            }
            AgentEvent::ToolCallFinished { tool_call_id, result, .. } => (tool_call_id, &result.content),
            AgentEvent::ObservedToolResult { tool_call_id, content, .. } => (tool_call_id, content),
            _ => continue,
        };
        let found = match pending.remove(id.as_str()) {
            Some(Opens::Command) => printed_links(content),
            Some(Opens::Connector) => content
                .split(|c: char| c.is_whitespace() || "\"'\\,<>()".contains(c))
                .find(|word| is_pr_url(word))
                .into_iter()
                .collect(),
            None => continue,
        };
        for url in found {
            if !urls.iter().any(|known| known == url) {
                urls.push(url.to_string());
            }
        }
    }
    urls
}

/// `gh` prints a new PR's link alone on its line. Judged by the line, not by
/// the call's `ok`: a script can open a PR and then fail on a later step. For
/// a branch that already has one, `gh` says so (always in English) and prints
/// that PR's link below.
fn printed_links(output: &str) -> Vec<&str> {
    let mut before = "";
    let mut links = Vec::new();
    for line in output.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if is_pr_url(line) && !before.ends_with("already exists:") {
            links.push(line);
        }
        before = line;
    }
    links
}

/// A shell tool's input: a command line, or its arguments one by one.
fn input_runs_pr_create(input: &serde_json::Value) -> bool {
    match input.get("command").or_else(|| input.get("cmd")) {
        Some(serde_json::Value::String(line)) => script_runs_pr_create(line),
        Some(serde_json::Value::Array(args)) => {
            let words: Vec<String> = args.iter().filter_map(|arg| arg.as_str()).map(str::to_string).collect();
            command_runs_pr_create(&words)
        }
        _ => false,
    }
}

/// Whether any command of a shell script is `gh pr create`. Not a shell
/// parser: it knows quotes, comments, heredocs and what separates commands,
/// which is enough to tell a command from text that mentions one.
fn script_runs_pr_create(script: &str) -> bool {
    let mut words: Vec<String> = Vec::new();
    let mut word: Option<String> = None;
    let mut quote: Option<char> = None;
    let mut heredocs: Vec<String> = Vec::new();
    let mut chars = script.chars().peekable();
    while let Some(c) = chars.next() {
        if let Some(open) = quote {
            match c {
                _ if c == open => quote = None,
                '\\' if open == '"' => word.get_or_insert_default().extend(chars.next()),
                _ => word.get_or_insert_default().push(c),
            }
            continue;
        }
        match c {
            '\'' | '"' => {
                quote = Some(c);
                word.get_or_insert_default();
            }
            // A backslash at the end of a line continues the command.
            '\\' => match chars.next() {
                Some('\n') | None => {}
                Some(escaped) => word.get_or_insert_default().push(escaped),
            },
            '#' if word.is_none() => while chars.next_if(|c| *c != '\n').is_some() {},
            '<' if chars.peek() == Some(&'<') => {
                chars.next();
                words.extend(word.take());
                if chars.next_if_eq(&'<').is_some() {
                    continue; // `<<<` feeds a word, not lines.
                }
                chars.next_if_eq(&'-');
                while chars.next_if(|c| *c == ' ').is_some() {}
                let mut end = String::new();
                while let Some(c) = chars.next_if(|c| !c.is_whitespace() && !";|&()<>".contains(*c)) {
                    if !"'\"\\".contains(c) {
                        end.push(c);
                    }
                }
                heredocs.push(end);
            }
            ';' | '&' | '|' | '(' | ')' | '`' | '\n' => {
                words.extend(word.take());
                if command_runs_pr_create(&words) {
                    return true;
                }
                words.clear();
                if c == '\n' {
                    for end in heredocs.drain(..) {
                        loop {
                            let mut line = String::new();
                            while let Some(c) = chars.next_if(|c| *c != '\n') {
                                line.push(c);
                            }
                            if chars.next().is_none() || line.trim() == end {
                                break;
                            }
                        }
                    }
                }
            }
            c if c.is_whitespace() => words.extend(word.take()),
            c => word.get_or_insert_default().push(c),
        }
    }
    words.extend(word);
    command_runs_pr_create(&words)
}

/// One command's words: `gh pr create`, behind what may stand before a
/// command, or handed to a shell with `-c`.
fn command_runs_pr_create(words: &[String]) -> bool {
    const LEADS: [&str; 12] = ["env", "command", "exec", "time", "if", "then", "else", "do", "while", "until", "!", "{"];
    let is_lead = |word: &&String| {
        LEADS.contains(&word.as_str())
            || word.split_once('=').is_some_and(|(name, _)| {
                !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            })
    };
    let mut rest = words.iter().skip_while(is_lead);
    let program = rest.next().map(|word| word.rsplit('/').next().unwrap_or(word)).unwrap_or_default();
    if matches!(program, "sh" | "bash" | "zsh") {
        return rest
            .skip_while(|word| !(word.starts_with('-') && !word.starts_with("--") && word.ends_with('c')))
            .nth(1)
            .is_some_and(|script| script_runs_pr_create(script));
    }
    if program != "gh" {
        return false;
    }
    // `gh -R owner/repo pr create`: the flag may come first.
    let mut names = Vec::new();
    while let Some(word) = rest.next() {
        if word == "-R" || word == "--repo" {
            rest.next();
        } else if !word.starts_with('-') {
            names.push(word.as_str());
        }
        if names.len() == 2 {
            break;
        }
    }
    names == ["pr", "create"] || names == ["pr", "new"]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::types::ToolResult;

    #[test]
    fn only_a_command_that_is_run_counts() {
        for runs in [
            "gh pr create --fill",
            "git push && gh  pr create --title 'a; b'",
            "url=$(gh pr create --fill)",
            "GH_TOKEN=x /opt/homebrew/bin/gh pr create",
            "gh -R o/r pr create",
            "gh pr \\\n  create --fill",
            "bash -lc 'cd x; gh pr create'",
            "if gh pr create; then echo ok; fi",
            "# don't push twice\ngh pr create",
            "cat > a.py <<'E'\nx = \"it's\nE\ngh pr create",
        ] {
            assert!(script_runs_pr_create(runs), "{runs}");
        }
        for only_mentions in [
            "grep 'gh pr create' log",
            "grep -h gh pr create log",
            "echo \"gh pr create\"",
            "git commit -m 'then; gh pr create'",
            "echo hi # gh pr create",
            "cat > notes.md <<E\ngh pr create\nE\nls",
            "gh pr view 9",
            "gh pr list --search create",
            "",
        ] {
            assert!(!script_runs_pr_create(only_mentions), "{only_mentions}");
        }
    }

    #[test]
    fn a_conversation_knows_the_pull_requests_it_opened() {
        let url = |n: u32| format!("https://github.com/o/r/pull/{n}");
        let started = |id: &str, name: &str, input: serde_json::Value| AgentEvent::ToolCallStarted {
            run_id: "r".into(), tool_call_id: id.into(), name: name.into(), input,
            summary: String::new(), capability: None, ts: 1,
        };
        let finished = |id: &str, content: String| AgentEvent::ToolCallFinished {
            run_id: "r".into(), tool_call_id: id.into(),
            result: ToolResult { ok: true, content, metadata: None }, ts: 2,
        };
        let observed = |id: &str, command: &str, content: String| [
            AgentEvent::ObservedToolCall {
                run_id: "r".into(), tool_call_id: id.into(), provider: "codex".into(), name: "Bash".into(),
                input: serde_json::json!({ "command": command }), summary: String::new(),
                parent_tool_call_id: None, ts: 1,
            },
            AgentEvent::ObservedToolResult {
                run_id: "r".into(), tool_call_id: id.into(), ok: true, content, parent_tool_call_id: None, ts: 2,
            },
        ];
        let mut events = vec![
            // Kit's own command, two PRs in one go.
            started("a", "run_command", serde_json::json!({ "command": "git push && gh pr create --fill" })),
            finished("a", format!("Creating pull request\n\n{}\n{}\n", url(1), url(2))),
            // A GitHub connector.
            started("b", "mcp__github__create_pull_request", serde_json::json!({ "title": "x" })),
            finished("b", format!("{{\"id\":1,\"html_url\":\"{}\",\"diff_url\":\"{}.diff\"}}", url(3), url(3))),
        ];
        events.extend(observed("c", "gh pr create --title y", url(4)));
        // Opened, then a later step of the same script failed.
        events.extend([
            started("g", "run_command", serde_json::json!({ "command": ["bash", "-lc", "gh  pr create --fill; npm test"] })),
            AgentEvent::ToolCallFinished {
                run_id: "r".into(), tool_call_id: "g".into(),
                result: ToolResult { ok: false, content: format!("{}\n1 test failed", url(5)), metadata: None }, ts: 2,
            },
        ]);
        // Already there, only read, or only mentioned: not opened here.
        events.extend(observed("d", "gh pr create --title y", format!("a pull request for branch \"x\" already exists:\n{}", url(6))));
        events.extend([
            started("h", "write_file", serde_json::json!({ "path": "notes.md", "content": "run gh pr create" })),
            finished("h", url(7)),
        ]);
        events.extend(observed("e", "gh pr view 9", url(9)));
        events.extend(observed("f", "grep 'gh pr create' log", format!("\"prUrl\":\"{}\"", url(8))));
        assert_eq!(opened_pull_requests(&events), [url(1), url(2), url(3), url(4), url(5)]);
    }
}
