//! The app's client for a Run host in another process: the local `klide
//! ptyd` (`daemon_client`) or a Remote machine's (`remote_machine`). Those
//! adapters say how to reach the host and where its durable transcript is;
//! this module owns following a Run once — one watcher per conversation,
//! replay of the durable gap, resumed streaming, reconnect, and control.
//!
//! The wire is `pty_wire`; the bytes travel over `pty_transport`.
use super::*;
use crate::pty_wire::{ChatControl, Event, Request, Response};
use std::io::BufRead;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

pub(super) type Reader = Box<dyn BufRead + Send>;
pub(super) type Deliver = Box<dyn Fn(AgentEvent, u64) + Send>;

/// How a watcher treats a host it can no longer reach.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) enum Reconnect {
    /// The local daemon: resubscribe at once after a lost stream; when that
    /// fails too, settle on the durable tail and report the lost connection.
    Once,
    /// A Remote machine: retry after `Duration` for as long as the host
    /// still owns the Run (asked on every reconnect).
    Forever(Duration),
}

/// One Run host as seen from the app. Hooks default to nothing.
pub(super) trait Host: Send + 'static {
    fn subscribe(&self) -> Result<Reader, String>;
    /// The conversation's durable events from seq 0.
    fn snapshot(&self, id: &str) -> Result<Vec<AgentEvent>, String>;
    /// Whether the host still runs `id` (asked only by `Reconnect::Forever`).
    fn owns(&self, _id: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn reconnect(&self) -> Reconnect;
    /// The stream is (re)attached and its snapshot replayed — or it is lost.
    fn connection(&self, _connected: bool, _error: Option<String>) {}
    /// A wire event that is not this conversation's chat event.
    fn wire(&self, _event: Event) {}
    /// A live event arrived in order (`seq` is its durable index).
    fn observed(&self, _seq: u64, _event: &AgentEvent) {}
    /// The Run's terminal event, before it is delivered.
    fn settled(&self, _event: &AgentEvent) {}
}

/// One request through a host's transport; a host's `Err` reply is an `Err`.
pub(super) fn request(
    send: impl FnOnce(&Request) -> Result<Response, String>,
    request: &Request,
) -> Result<Response, String> {
    match send(request)? {
        Response::Err { message } => Err(message),
        response => Ok(response),
    }
}

/// Answer a card or Stop the Run on whichever host `send` reaches.
pub(super) fn control(
    send: impl FnOnce(&Request) -> Result<Response, String>,
    id: &str,
    control: ChatControl,
) -> Result<bool, String> {
    let wire = Request::ChatControl { run_id: id.into(), control };
    match request(send, &wire)? {
        Response::ChatControlled { answered } => Ok(answered),
        _ => Err("Unexpected Run host response".into()),
    }
}

static WATCHED: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
fn watched() -> &'static Mutex<HashMap<String, u64>> {
    WATCHED.get_or_init(Default::default)
}
static GENERATION: AtomicU64 = AtomicU64::new(1);

fn current(id: &str, generation: u64) -> bool {
    watched().lock().map_or(false, |w| w.get(id) == Some(&generation))
}

/// The app's delivery of one event: attention, the `agent-run:{id}`
/// broadcast, and the starting panel's channel when there is one.
pub(super) fn app_delivery(
    app: tauri::AppHandle,
    id: String,
    channel: Option<Channel<AgentEvent>>,
) -> Deliver {
    Box::new(move |event, seq| {
        attention::emit(&app, &id, seq, &event);
        let _ = app.emit(
            &format!("agent-run:{id}"),
            RunEventEnvelope {
                seq,
                event: event.clone(),
            },
        );
        if let Some(channel) = &channel {
            let _ = channel.send(event);
        }
    })
}

/// One observer per active conversation, never one per saved conversation.
/// `started` is the stream a start subscribed before dispatch; it supersedes
/// any watcher already following `id`. Without it an existing watcher is
/// kept. A `Reconnect::Once` host is subscribed here, so the caller hears an
/// unreachable host; a `Forever` host is subscribed by the watcher, retrying.
pub(super) fn watch<H: Host>(
    host: H,
    id: String,
    deliver: Deliver,
    started: Option<Reader>,
    from: u64,
) -> Result<(), String> {
    let mut watchers = watched().lock().map_err(|_| "Run watcher unavailable")?;
    if started.is_none() && watchers.contains_key(&id) {
        return Ok(());
    }
    let ready = match started {
        Some(reader) => Some(reader),
        None if host.reconnect() == Reconnect::Once => Some(host.subscribe()?),
        None => None,
    };
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    watchers.insert(id.clone(), generation);
    std::thread::spawn(move || {
        let watch = Watch { id: &id, generation, deliver: &deliver };
        follow(&host, &watch, ready, from);
        let mut watchers = watched().lock().unwrap_or_else(|e| e.into_inner());
        if watchers.get(&id) == Some(&generation) {
            watchers.remove(&id);
        }
    });
    Ok(())
}

struct Watch<'a> {
    id: &'a str,
    generation: u64,
    deliver: &'a Deliver,
}

impl Watch<'_> {
    /// False once a newer watcher took over: this one must stop delivering.
    fn deliver(&self, event: AgentEvent, seq: u64) -> bool {
        if !current(self.id, self.generation) {
            return false;
        }
        (self.deliver)(event, seq);
        true
    }
}

enum Lost {
    /// Subscribing failed: the host is unreachable.
    Unreachable(String),
    /// The stream ended, replay failed, or the stream skipped a sequence.
    Stream(String),
}

/// Reconnect first, replay the durable gap, then consume live events;
/// sequence numbers remove overlap. Returns when the Run settled, the host
/// was given up on, or a newer watcher superseded this one.
fn follow<H: Host>(host: &H, watch: &Watch, mut ready: Option<Reader>, from: u64) {
    let mut next = from;
    loop {
        let lost = match ready.take().map_or_else(|| host.subscribe(), Ok) {
            Err(error) => Lost::Unreachable(error),
            Ok(reader) => match attach(host, watch, reader, &mut next) {
                Ok(()) => return,
                Err(lost) => lost,
            },
        };
        match (host.reconnect(), lost) {
            (Reconnect::Forever(delay), Lost::Unreachable(error) | Lost::Stream(error)) => {
                host.connection(false, Some(error));
                std::thread::sleep(delay);
            }
            (Reconnect::Once, Lost::Stream(_)) => {}
            (Reconnect::Once, Lost::Unreachable(_)) => {
                // A lost socket must not leave the panel busy forever. Fill
                // the durable gap; without an outcome there, say so.
                let settled = host
                    .snapshot(watch.id)
                    .map(|events| replay(host, watch, events, &mut next))
                    .unwrap_or(Ok(false));
                if settled == Ok(false) {
                    // Not the Run's outcome and never on disk — the host may
                    // still be running it. Delivered one past the last
                    // durable index, so it collides with nothing a snapshot
                    // could hold; a reopen shows whatever the Run did.
                    watch.deliver(disconnected(watch.id), next);
                }
                return;
            }
        }
        if !current(watch.id, watch.generation) {
            return;
        }
    }
}

/// `Ok(())` once the Run settled or this watcher was superseded.
fn attach<H: Host>(host: &H, watch: &Watch, mut reader: Reader, next: &mut u64) -> Result<(), Lost> {
    // Subscribed before this snapshot: events arriving during replay stay
    // buffered in `reader`; sequence numbers remove the overlap.
    let events = host.snapshot(watch.id).map_err(Lost::Stream)?;
    host.connection(true, None);
    if replay(host, watch, events, next).unwrap_or(true) {
        return Ok(());
    }
    if let Reconnect::Forever(_) = host.reconnect() {
        if !host.owns(watch.id).map_err(Lost::Stream)? {
            // The Run may have settled after the first snapshot. Its final
            // event was written before the owner retired, so read that tail
            // before declaring an interruption.
            let events = host.snapshot(watch.id).map_err(Lost::Stream)?;
            if !replay(host, watch, events, next).unwrap_or(true) {
                watch.deliver(interrupted(watch.id), *next);
            }
            return Ok(());
        }
    }
    loop {
        let line = match crate::pty_wire::read_line_capped(&mut reader) {
            Ok(Some(line)) => line,
            Ok(None) => return Err(Lost::Stream("SSH connection closed; reconnecting".into())),
            Err(error) => return Err(Lost::Stream(error.to_string())),
        };
        match serde_json::from_str::<Event>(&line) {
            Ok(Event::Chat { run_id, seq, event }) if run_id == watch.id => {
                if seq < *next {
                    continue;
                }
                if seq != *next {
                    return Err(Lost::Stream("Remote stream gap; replaying".into()));
                }
                host.observed(seq, &event);
                if !step(host, watch, event, next).unwrap_or(true) {
                    continue;
                }
                return Ok(());
            }
            Ok(event) => host.wire(event),
            Err(_) => {}
        }
    }
}

/// Deliver `events[next..]` until the terminal one. `Ok(true)` when the Run
/// settled; `Err(())` when this watcher was superseded.
fn replay<H: Host>(host: &H, watch: &Watch, events: Vec<AgentEvent>, next: &mut u64) -> Result<bool, ()> {
    for event in events.into_iter().skip(*next as usize) {
        if step(host, watch, event, next)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Deliver one in-order event at `next`. `Ok(true)` when it settled the Run.
fn step<H: Host>(host: &H, watch: &Watch, event: AgentEvent, next: &mut u64) -> Result<bool, ()> {
    let done = terminal(&event);
    if done {
        host.settled(&event);
    }
    if !watch.deliver(event, *next) {
        return Err(());
    }
    *next += 1;
    Ok(done)
}

fn terminal(event: &AgentEvent) -> bool {
    matches!(event, AgentEvent::RunResult { .. } | AgentEvent::RunError { .. })
}

/// The synthetic terminal event for a lost local socket: the panel must not
/// stay busy forever, and the transcript must not gain a line the daemon did
/// not write.
fn disconnected(id: &str) -> AgentEvent {
    AgentEvent::RunError {
        run_id: id.to_string(),
        error: AgentError {
            code: error_code::RUN_HOST_DISCONNECTED.into(),
            message: "Lost connection to the background run. Reopen this conversation to check its state.".into(),
            detail: None,
            retryable: false,
        },
        ts: now_ms(),
    }
}

/// A reachable host with no owner and no durable result is an interrupted Run.
fn interrupted(id: &str) -> AgentEvent {
    AgentEvent::RunError {
        run_id: id.to_string(),
        error: AgentError {
            code: error_code::RUN_HOST_FAILED.into(),
            message: "The remote host no longer owns this task and did not record a final result. Inspect its worktree before retrying.".into(),
            detail: None,
            retryable: false,
        },
        ts: now_ms(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::mpsc;

    fn delta(id: &str, text: &str) -> AgentEvent {
        AgentEvent::AssistantDelta { run_id: id.into(), message_id: "m".into(), text: text.into(), thinking: None, ts: 0 }
    }
    fn result(id: &str) -> AgentEvent {
        AgentEvent::RunResult { run_id: id.into(), result: serde_json::json!({"status":"done"}), ts: 1 }
    }
    fn line(id: &str, seq: u64, event: AgentEvent) -> String {
        serde_json::to_string(&Event::Chat { run_id: id.into(), seq, event }).unwrap() + "\n"
    }

    /// A host whose snapshots and streams are scripted, one per call; the
    /// last of each repeats.
    struct Fake {
        snapshots: Mutex<VecDeque<Vec<AgentEvent>>>,
        streams: Mutex<VecDeque<String>>,
        owns: bool,
        reconnect: Reconnect,
        settled: mpsc::Sender<AgentEvent>,
    }
    impl Host for Fake {
        fn subscribe(&self) -> Result<Reader, String> {
            let mut streams = self.streams.lock().unwrap();
            let text = if streams.len() > 1 { streams.pop_front() } else { streams.front().cloned() };
            text.map(|t| Box::new(std::io::Cursor::new(t.into_bytes())) as Reader).ok_or_else(|| "unreachable".into())
        }
        fn snapshot(&self, _id: &str) -> Result<Vec<AgentEvent>, String> {
            let mut snapshots = self.snapshots.lock().unwrap();
            Ok(if snapshots.len() > 1 { snapshots.pop_front().unwrap() } else { snapshots.front().cloned().unwrap_or_default() })
        }
        fn owns(&self, _id: &str) -> Result<bool, String> {
            Ok(self.owns)
        }
        fn reconnect(&self) -> Reconnect {
            self.reconnect
        }
        fn settled(&self, event: &AgentEvent) {
            let _ = self.settled.send(event.clone());
        }
    }

    fn run(id: &str, host: impl FnOnce(mpsc::Sender<AgentEvent>) -> Fake, from: u64) -> (Vec<(u64, AgentEvent)>, Vec<AgentEvent>) {
        let (seen_tx, seen) = mpsc::channel();
        let (settled_tx, settled) = mpsc::channel();
        let deliver: Deliver = Box::new(move |event, seq| { let _ = seen_tx.send((seq, event)); });
        watch(host(settled_tx), id.into(), deliver, None, from).unwrap();
        let mut out = Vec::new();
        while let Ok(item) = seen.recv_timeout(Duration::from_secs(5)) {
            let done = terminal(&item.1);
            out.push(item);
            if done { break; }
        }
        (out, settled.try_iter().collect())
    }

    #[test]
    fn completion_between_snapshot_and_owner_check_is_replayed_as_success() {
        let id = "rhc-owner-retired";
        let (seen, _) = run(id, |settled| Fake {
            // The owner retires only after writing this result: the second
            // read holds it though the first did not.
            snapshots: Mutex::new(VecDeque::from([vec![delta(id, "old"), delta(id, "current")], vec![delta(id, "old"), delta(id, "current"), result(id)]])),
            streams: Mutex::new(VecDeque::from([String::new()])),
            owns: false,
            reconnect: Reconnect::Forever(Duration::from_millis(10)),
            settled,
        }, 1);
        assert_eq!(seen.len(), 2);
        assert!(matches!(seen[0], (1, AgentEvent::AssistantDelta { .. })));
        assert!(matches!(seen[1], (2, AgentEvent::RunResult { .. })));
    }

    #[test]
    fn a_stream_gap_is_filled_from_the_transcript_and_the_outcome_settles_once() {
        let id = "rhc-gap";
        let (seen, settled) = run(id, |settled| Fake {
            snapshots: Mutex::new(VecDeque::from([vec![], vec![delta(id, "a"), delta(id, "b"), result(id)]])),
            // Seq 1 never arrives live; the reconnect replays it from disk.
            streams: Mutex::new(VecDeque::from([line(id, 0, delta(id, "a")) + &line(id, 2, result(id)), String::new()])),
            owns: true,
            reconnect: Reconnect::Once,
            settled,
        }, 0);
        assert_eq!(seen.iter().map(|(seq, _)| *seq).collect::<Vec<_>>(), [0, 1, 2]);
        assert_eq!(settled.len(), 1);
    }
}
