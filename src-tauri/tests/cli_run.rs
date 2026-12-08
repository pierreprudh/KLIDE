//! `klide run` end to end: the real binary, an isolated HOME, and a loopback
//! model stand-in. No GUI, real model or user credential is involved.
#![cfg(unix)]
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

/// Answers every chat request in turn from `script`: a tool call, or text.
fn serve(script: Vec<serde_json::Value>) -> (String, Arc<AtomicUsize>) {
    let (address, calls, _) = serve_recorded(script);
    (address, calls)
}

fn serve_recorded(script: Vec<serde_json::Value>) -> (String, Arc<AtomicUsize>, Arc<Mutex<Vec<serde_json::Value>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}/v1", listener.local_addr().unwrap());
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            respond(stream, &script, &counter, &captured);
        }
    });
    (address, calls, requests)
}

fn respond(mut stream: TcpStream, script: &[serde_json::Value], calls: &AtomicUsize, requests: &Mutex<Vec<serde_json::Value>>) {
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut start = String::new();
    if !reader.read_line(&mut start).is_ok_and(|n| n > 0) {
        return;
    }
    let mut length = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line == "\r\n" || line.is_empty() {
            break;
        }
        if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = v.trim().parse().unwrap();
        }
    }
    let mut input = vec![0; length];
    let _ = reader.read_exact(&mut input);
    if !start.starts_with("POST ") {
        let body = r#"{"object":"list","data":[{"id":"fixture"}]}"#;
        let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        return;
    }
    let n = calls.fetch_add(1, Ordering::SeqCst);
    requests.lock().unwrap().push(serde_json::from_slice(&input).unwrap());
    let mut delta = script.get(n).cloned().unwrap_or(json!({"content":"(script ended)"}));
    let forced_finish = delta.as_object_mut().and_then(|d| d.remove("__finish_reason"));
    let finish = forced_finish.as_ref().and_then(|v|v.as_str()).unwrap_or_else(||if delta.get("tool_calls").is_some() { "tool_calls" } else { "stop" });
    let body = format!(
        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
        json!({"choices":[{"index":0,"delta":delta}]}),
        json!({"choices":[{"index":0,"delta":{},"finish_reason":finish}],"usage":{"prompt_tokens":10,"completion_tokens":5}})
    );
    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
}

#[test]
fn output_limit_recovery_changes_the_actual_custom_provider_request() {
    let (address, _, requests) = serve_recorded(vec![
        json!({"reasoning":"Still thinking", "__finish_reason":"length"}),
        json!({"tool_calls":[{"index":0,"id":"read","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"note.txt\"}"}}]}),
        json!({"content":"Recovered with an answer"}),
    ]);
    let sandbox = Sandbox::new("wire-output-recovery", &address);
    std::fs::write(sandbox.workspace().join("note.txt"), "ready").unwrap();
    let out = sandbox.run(&["--model","custom:cli-fixture/fixture","--format","json","Answer briefly"]);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    let seen = requests.lock().unwrap();
    assert_eq!(seen.len(), 3);
    assert_eq!(seen[0].get("max_tokens"), None, "the initial endpoint default must stay unchanged");
    // Fixture usage reports five completion tokens; retries must never raise it.
    assert_eq!(seen[1]["max_tokens"], 5, "recovery must reach the wire, not just a steering message");
    assert_eq!(seen[2].get("max_tokens"), None, "usable progress restores the initial endpoint default");
}

struct Sandbox {
    dir: PathBuf,
}
impl Sandbox {
    fn new(name: &str, address: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("klide-cli-run-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("home/.klide")).unwrap();
        std::fs::create_dir_all(dir.join("workspace")).unwrap();
        std::fs::write(
            dir.join("home/.klide/custom_providers.json"),
            json!([{"id":"custom:cli-fixture","label":"Fixture","baseUrl":address,"defaultModel":"fixture"}]).to_string(),
        )
        .unwrap();
        Self { dir }
    }
    fn workspace(&self) -> PathBuf {
        self.dir.join("workspace")
    }
    fn run(&self, args: &[&str]) -> Output {
        // One `klide run` at a time. Started all at once on a loaded CI
        // runner, a run now and then refused its own fresh conversation as
        // busy or never finished (seen 3 times on 2026-12-06, never locally);
        // in turn they cost seconds, and a flake costs a 13-minute re-run.
        static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
        let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut child = Command::new(env!("CARGO_BIN_EXE_klide"))
            .arg("run")
            .args(args)
            .env("HOME", self.dir.join("home"))
            .env("KLIDE_DATA_DIR", self.dir.join("data"))
            .env_remove("DEEPSEEK_API_KEY")
            .current_dir(self.workspace())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        while child.try_wait().unwrap().is_none() {
            assert!(std::time::Instant::now() < deadline, "klide run did not finish");
            std::thread::sleep(Duration::from_millis(50));
        }
        child.wait_with_output().unwrap()
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn contract_delta(task: &str, path: &str, check: serde_json::Value) -> serde_json::Value {
    json!({"tool_calls":[{"index":0,"id":"contract","type":"function","function":{
        "name":"set_completion_contract","arguments":json!({
            "required_artifacts":[{"path":path}],
            "acceptance_criteria":[{"id":"acceptance","description":task,"source_quote":task,"check":check}]
        }).to_string()
    }}]})
}

fn coverage_delta(task: &str) -> serde_json::Value {
    json!({"content":json!({"approved":true,"requirements":[{"source_quote":task,
        "criterion_ids":["acceptance"],"adequate":true,"reason":"The fixture assertion checks the requested output."}],"omissions":[]}).to_string()})
}

#[test]
fn a_task_prints_the_answer_and_exits_zero() {
    let (address, calls) = serve(vec![json!({"content":"The test asserts 1 + 1 = 3."})]);
    let sandbox = Sandbox::new("answer", &address);
    let out = sandbox.run(&["--model", "custom:cli-fixture/fixture", "why does the test fail?"]);
    assert_eq!(out.status.code(), Some(0), "stderr: {}", text(&out.stderr));
    assert!(text(&out.stdout).contains("The test asserts 1 + 1 = 3."), "stdout: {}", text(&out.stdout));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[test]
fn work_cannot_claim_success_without_an_acceptance_contract() {
    let (address, _) = serve(vec![json!({"content":"Done: required.txt has been created."})]);
    let sandbox = Sandbox::new("missing-contract", &address);
    let out = sandbox.run(&["--model", "custom:cli-fixture/fixture", "--work", "--allow-commands",
        "--format", "json", "Create required.txt and verify its contents."]);
    assert_eq!(out.status.code(), Some(1), "{}", text(&out.stdout));
    assert!(text(&out.stdout).contains("completion_check_failed"));
    assert!(!sandbox.workspace().join("required.txt").exists());
}

#[test]
fn work_without_allow_commands_never_runs_a_command() {
    let marker = "klide-cli-run-marker";
    let (address, calls) = serve(vec![
        json!({"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"run_command","arguments":json!({"command":format!("touch {marker}")}).to_string()}}]}),
        json!({"content":"I could not run it."}),
    ]);
    let sandbox = Sandbox::new("no-commands", &address);
    let out = sandbox.run(&["--model", "custom:cli-fixture/fixture", "--work", "--format", "json", "touch the marker"]);
    assert_eq!(out.status.code(), Some(1), "stderr: {}", text(&out.stderr));
    assert!(!sandbox.workspace().join(marker).exists(), "a command ran without --allow-commands");
    // No contract without commands (its checks could not run): the turn ends on
    // its answer, and the exit code still refuses to call it verified.
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert!(text(&out.stderr).contains("not verified"), "stderr: {}", text(&out.stderr));
    // --format json: every stdout line is one event.
    let stdout = text(&out.stdout);
    assert!(stdout.lines().filter(|l| !l.is_empty()).all(|l| serde_json::from_str::<serde_json::Value>(l).is_ok()));
    assert!(stdout.contains("\"type\":\"run_result\""));
}

#[test]
fn a_missing_key_names_the_variable_and_exits_three() {
    let (address, calls) = serve(vec![]);
    let sandbox = Sandbox::new("no-key", &address);
    let out = sandbox.run(&["--model", "deepseek/deepseek-chat", "hello"]);
    assert_eq!(out.status.code(), Some(3), "stderr: {}", text(&out.stderr));
    assert!(text(&out.stderr).contains("DEEPSEEK_API_KEY"), "stderr: {}", text(&out.stderr));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[test]
fn usage_mistakes_exit_two() {
    let sandbox = Sandbox::new("usage", "http://127.0.0.1:9/v1");
    assert_eq!(sandbox.run(&["--allow-commands", "x"]).status.code(), Some(2));
    assert_eq!(sandbox.run(&[]).status.code(), Some(2));
    assert_eq!(sandbox.run(&["--help"]).status.code(), Some(0));
}

#[test]
fn a_headless_failure_loop_falls_back_without_waiting_for_an_advisor() {
    let call = |id: &str| json!({"tool_calls":[{"index":0,"id":id,"type":"function","function":{
        "name":"create_file","arguments":json!({"path":"exists.txt","contents":"again"}).to_string()
    }}]});
    let (address, calls) = serve(vec![
        contract_delta("complete the task", "exists.txt", json!({"type":"file_contains","path":"exists.txt","text":"keep"})),
        coverage_delta("complete the task"),
        call("a"), call("b"), json!({"content":"I changed approach."})]);
    let sandbox = Sandbox::new("advisor-fallback", &address);
    std::fs::write(sandbox.workspace().join("exists.txt"), "keep").unwrap();
    let out = sandbox.run(&["--model", "custom:cli-fixture/fixture", "--work", "--allow-commands", "--format", "json", "complete the task"]);
    assert_eq!(out.status.code(), Some(0), "stderr: {}", text(&out.stderr));
    let stdout = text(&out.stdout);
    assert!(stdout.contains("advisor_requested"), "the real failure-loop escalation must be exercised");
    assert!(stdout.contains("advisor_resolved"), "the CLI must answer the escalation");
    assert_eq!(calls.load(Ordering::SeqCst), 5);
    assert_eq!(std::fs::read_to_string(sandbox.workspace().join("exists.txt")).unwrap(), "keep");
}

#[test]
fn container_command_approval_refuses_a_normal_host() {
    if cfg!(target_os = "linux") && std::path::Path::new("/.dockerenv").is_file() { return; }
    let (address, calls) = serve(vec![]);
    let sandbox = Sandbox::new("container-guard", &address);
    let out = sandbox.run(&["--work", "--allow-commands", "--approve-container-commands", "task"]);
    assert_eq!(out.status.code(), Some(2));
    assert!(text(&out.stderr).contains("Linux Docker container"));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[test]
fn an_explicit_completion_check_blocks_false_done_without_tools() {
    let (address, calls) = serve(vec![json!({"content":"Done."})]);
    let sandbox = Sandbox::new("check-without-work", &address);
    let out = sandbox.run(&["--model", "custom:cli-fixture/fixture", "--work", "--allow-commands",
        "--check-command", "test -f required.txt", "--format", "json", "create required.txt"]);
    assert_eq!(out.status.code(), Some(1), "stdout: {} stderr: {}", text(&out.stdout), text(&out.stderr));
    assert!(text(&out.stdout).contains("goal_check_failed"));
    assert_eq!(calls.load(Ordering::SeqCst), 3, "bounded check retries");
}

#[test]
fn completion_checks_can_pass_or_time_out() {
    for (name, command, expected, calls_expected) in [
        ("check-pass", "test -f existing.txt", 0, 1),
        ("check-timeout", "sleep 5", 1, 3),
    ] {
        let (address, calls) = serve(vec![json!({"content":"Done."})]);
        let sandbox = Sandbox::new(name, &address);
        std::fs::write(sandbox.workspace().join("existing.txt"), "ready").unwrap();
        let out = sandbox.run(&["--model", "custom:cli-fixture/fixture", "--work", "--allow-commands",
            "--check-command", command, "--check-timeout-secs", "1", "verify the workspace"]);
        assert_eq!(out.status.code(), Some(expected), "{name}: {}", text(&out.stderr));
        assert_eq!(calls.load(Ordering::SeqCst), calls_expected, "{name}");
    }
}

#[test]
fn the_default_work_gate_repairs_a_regex_with_the_wrong_capture_shape() {
    let task="Write regex.txt so re.findall returns dates as strings";
    let wrong=r"((\d{4})-\d{2}-\d{2})";
    let correct=r"(\d{4}-\d{2}-\d{2})";
    let check="python3 -c \"import re; p=open('regex.txt').read(); assert re.compile(p).groups == 1; assert re.findall(p,'2025-01-09') == ['2025-01-09']\"";
    let tool=|id:&str,name:&str,args:serde_json::Value|json!({"tool_calls":[{"index":0,"id":id,"type":"function","function":{"name":name,"arguments":args.to_string()}}]});
    let (address,calls)=serve(vec![
        contract_delta(task,"regex.txt",json!({"type":"command","command":check})),
        coverage_delta(task),
        tool("wrong","create_file",json!({"path":"regex.txt","contents":wrong})),
        json!({"content":"Done."}),
        tool("repair","write_file",json!({"path":"regex.txt","old_str":wrong,"new_str":correct})),
        json!({"content":"The exact output interface is now verified."}),
    ]);
    let sandbox=Sandbox::new("regex-contract-repair",&address);
    let out=sandbox.run(&["--model","custom:cli-fixture/fixture","--work","--allow-commands","--format","json",task]);
    assert_eq!(out.status.code(),Some(0),"stdout: {} stderr: {}",text(&out.stdout),text(&out.stderr));
    assert_eq!(std::fs::read_to_string(sandbox.workspace().join("regex.txt")).unwrap(),correct);
    assert_eq!(calls.load(Ordering::SeqCst),6);
    let events:Vec<serde_json::Value>=text(&out.stdout).lines().map(|s|serde_json::from_str(s).unwrap()).collect();
    let results:Vec<_>=events.iter().filter(|e|e["type"]=="run_result").collect();
    assert_eq!(results.len(),1,"no success may be emitted before the repair");
    assert_eq!(results[0]["result"]["completion"]["verified"],true);
    assert_eq!(results[0]["result"]["completion"]["attempt"],2);
    assert!(events.iter().any(|e|e["type"]=="context_injected" && e["content"].as_str().unwrap_or("").contains("Completion was NOT verified")));
}
