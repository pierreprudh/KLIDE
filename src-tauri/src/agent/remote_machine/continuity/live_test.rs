//! Opt-in acceptance test against an isolated Linux Run host over real SSH.
//! Never point this at a live data directory. Each phase runs as its own test
//! process, with an independent cache, placement directory and workspace.
use super::*;
use crate::{machine_connection::Fake, pty_transport::Ssh, remote_platform::HostOs};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

#[derive(Clone)]
struct Remote {
    provider: String,
    host: String,
    binary: String,
    data: String,
    observed: Arc<AtomicUsize>,
}

impl Remote {
    fn transport(&self) -> Ssh<'_> {
        Ssh {
            host: &self.host,
            os: HostOs::Linux,
            binary: &self.binary,
            data_dir: &self.data,
        }
    }

    fn send(&self, request: &Request) -> Result<Response, String> {
        crate::pty_client::request_on(&self.transport(), request)
    }

    // Only the endpoint is overridden. Production code normally hardcodes
    // ~/.klide/bin/klide and ~/.klide/run-host, which this test must never use.
    fn endpoint(&self) -> Fake {
        let remote = self.clone();
        Fake::new(move |request| remote.send(request))
    }

    fn start(
        &self,
        id: &str,
        binding: &Binding,
        text: &str,
        expected_seq: Option<u64>,
    ) -> Result<Response, String> {
        let request: StartRunRequest = serde_json::from_value(serde_json::json!({
            "runId": id, "workspaceRoot": "/local/continuity-test", "mode": "chat",
            "provider": self.provider, "model": "default", "initialText": text,
            "context": null, "systemPrompt": null, "runTimeoutSecs": 120,
        }))
        .unwrap();
        validate_request(&request)?;
        self.send(&Request::RemoteStart {
            request: Box::new(request),
            checkout: binding.checkout.clone(),
            expected_seq,
        })
    }

    fn watch(&self, id: &str, from: u64, reader: run_host_client::Reader) -> u64 {
        let (send, receive) = std::sync::mpsc::channel();
        run_host_client::watch(
            self.clone(),
            id.into(),
            Box::new(move |event, seq| {
                let _ = send.send((event, seq));
            }),
            Some(reader),
            from,
        )
        .unwrap();
        let mut next = from;
        loop {
            let (event, seq) = receive
                .recv_timeout(Duration::from_secs(135))
                .expect("timed out watching VPS");
            assert_eq!(next, seq, "stream replay overlapped or skipped an event");
            next += 1;
            match event {
                AgentEvent::RunResult { .. } => return next,
                AgentEvent::RunError { error, .. } => panic!("VPS turn failed: {}", error.message),
                _ => {}
            }
        }
    }
}

impl run_host_client::Host for Remote {
    fn subscribe(&self) -> Result<run_host_client::Reader, String> {
        crate::pty_client::subscribe_on(&self.transport())
    }
    fn snapshot(&self, id: &str) -> Result<Vec<AgentEvent>, String> {
        fetch_pages(0, |from_seq| {
            run_host_client::request(
                |r| self.send(r),
                &Request::RemoteRead {
                    run_id: id.into(),
                    from_seq,
                    limit: 256,
                },
            )
        })
    }
    fn owns(&self, id: &str) -> Result<bool, String> {
        match self.send(&Request::ChatStatus { run_id: id.into() })? {
            Response::ChatStatus { status, .. } => Ok(status.is_some()),
            _ => Err("expected chat status".into()),
        }
    }
    fn observed(&self, _seq: u64, _event: &AgentEvent) {
        self.observed.fetch_add(1, Ordering::SeqCst);
    }
    fn reconnect(&self) -> run_host_client::Reconnect {
        run_host_client::Reconnect::Forever(Duration::from_secs(2))
    }
}

#[test]
#[ignore = "Requires a disposable SSH host directory and uses a signed-in CLI subscription"]
fn live_continuity() {
    let get = |key| std::env::var(key).expect("missing live test configuration");
    let base = PathBuf::from(get("KLIDE_TEST_CLIENT"));
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    let scratch = get("KLIDE_TEST_VPS_DIR");
    let provider = get("KLIDE_TEST_PROVIDER");
    assert!(matches!(
        provider.as_str(),
        "codex" | "claude-code" | "vibe" | "opencode"
    ));
    let dir = Path::new(&scratch);
    assert!(dir.is_absolute() && !scratch.contains(".."));
    assert!(dir
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("klide-p03."));
    let remote = Remote {
        provider: provider.clone(),
        host: get("KLIDE_TEST_SSH"),
        binary: format!("{scratch}/klide"),
        data: format!("{scratch}/host"),
        observed: Default::default(),
    };
    let conn = remote.endpoint();
    let machine = serde_json::from_value(serde_json::json!({
        "id": "test-vps", "sshHost": remote.host,
        "checkouts": { root.to_str().unwrap(): format!("{scratch}/{provider}") },
    }))
    .unwrap();
    let (binding, repo) = destination(&conn, Some(machine), root.to_str().unwrap()).unwrap();
    let phase = get("KLIDE_TEST_PHASE");
    let rows = discover(&conn, &binding, repo.clone(), None)
        .unwrap()
        .unwrap();
    if phase == "start" {
        assert!(rows.is_empty(), "the test project must be empty");
        let id = transcripts::run_id();
        placement::place(&base, &id, &binding).unwrap();
        let reply = remote.start(&id, &binding,
            "This is a live Klide session continuity test. Remember the phrase amber-sparrow-742. Reply exactly FIRST-READY. Do not edit files or use tools.", None).unwrap();
        assert!(
            matches!(reply, Response::ChatStarted { from_seq: 0 }),
            "{reply:?}"
        );
        println!(
            "A pid={} started {id}, exiting immediately",
            std::process::id()
        );
        return;
    }
    assert_eq!(rows.len(), 1);
    let id = &rows[0].id;
    let runs = base.join("runs");
    let open = || attach(&conn, &base, &runs, &binding, repo.clone(), id).unwrap();
    println!(
        "{phase} pid={} discovered {id} active={}",
        std::process::id(),
        rows[0].active
    );
    if phase == "resume" {
        assert!(placement::all(&base).unwrap().is_empty(), "B must be fresh");
        assert!(cache().lock().unwrap().is_empty());
        assert!(destination(&conn, None, root.to_str().unwrap()).is_err());
        let mut other = binding.clone();
        other.checkout = scratch.clone();
        assert!(discover(&conn, &other, None, None)
            .unwrap()
            .unwrap()
            .is_empty());
        println!("B clean storage, wrong project empty, unsaved destination refused");
        let reader = crate::pty_client::subscribe_on(&remote.transport()).unwrap();
        let events = open();
        println!("B restored {} events", events.len());
        let end = match events.last() {
            Some(AgentEvent::RunResult { .. }) => events.len() as u64,
            Some(AgentEvent::RunError { error, .. }) => panic!("A failed: {}", error.message),
            _ => remote.watch(id, events.len() as u64, reader),
        };
        println!(
            "B first turn settled at {end}, live events={}",
            remote.observed.load(Ordering::SeqCst)
        );
        let events = open();
        assert_eq!(events.len() as u64, end);
        assert!(events.iter().any(|e| matches!(e, AgentEvent::AssistantMessage { content, .. }
            if content.iter().any(|c| matches!(c, AgentContentBlock::Text { text } if text.contains("FIRST-READY"))))));
        let reader = crate::pty_client::subscribe_on(&remote.transport()).unwrap();
        let reply = remote.start(id, &binding,
            "What phrase did I ask you to remember in my first message? Reply only with the phrase, exactly as I wrote it. Do not use any tools.", Some(end)).unwrap();
        assert!(
            matches!(reply, Response::ChatStarted { from_seq } if from_seq == end),
            "{reply:?}"
        );
        let last = remote.watch(id, end, reader);
        println!(
            "B continued at {end}, settled at {last}, total live events={}",
            remote.observed.load(Ordering::SeqCst)
        );
    } else {
        assert_eq!(phase, "verify");
        assert!(placement::get(&base, id).unwrap().is_some());
    }
    let events = open();
    assert_eq!(open().len(), events.len());
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, AgentEvent::UserMessage { .. }))
            .count(),
        2
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, AgentEvent::RunResult { .. }))
            .count(),
        2
    );
    let answer = events
        .iter()
        .rev()
        .find_map(|e| match e {
            AgentEvent::AssistantMessage { content, .. } => content.iter().find_map(|c| match c {
                AgentContentBlock::Text { text } => Some(text.trim()),
                _ => None,
            }),
            _ => None,
        })
        .unwrap();
    assert_eq!(answer, "amber-sparrow-742");
    assert_eq!(events.iter().filter(|e| matches!(e, AgentEvent::RunStarted { provider: actual, .. } if actual == &provider)).count(), 2);
    assert!(!transcript_path(&runs, id).exists());
    println!(
        "{phase}: verified two distinct turns, {} events, phrase recalled, no local writer",
        events.len()
    );
}
