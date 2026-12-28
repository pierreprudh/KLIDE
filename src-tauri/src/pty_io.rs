//! The two threads beside every PTY, shared by plain terminals (pty.rs) and
//! agent terminals (pty_host.rs).
//!
//! A PTY's kernel buffers are small: on macOS each holds about 1 KB. So
//! neither side of one may be made to wait. Pausing the thread that reads
//! blocks the program that prints (a 15 ms pause per read held agent terminals
//! to 55 KB/s), and writing from the main thread freezes the window for as long
//! as the program is too busy to read. The reader hands its chunks to the
//! coalescer, which decides when the interface hears of them; the writer thread
//! takes the input and does the waiting.

use std::io::Write;
use std::sync::{Arc, Mutex};

/// One frame: the shortest gap between two output emits of one session.
pub(crate) const PTY_EMIT_FRAME: std::time::Duration = std::time::Duration::from_millis(16);
/// A batch this big goes out without waiting for the frame to end.
pub(crate) const PTY_EMIT_MAX: usize = 256 * 1024;

/// Coalesce a PTY reader's chunks into at most one emit per frame without ever
/// slowing the reader. The first chunk after a quiet frame is emitted at once
/// (a keystroke echo never waits); chunks that arrive within a frame of the
/// last emit are gathered and sent together when it ends. The bounded channel
/// is the only backpressure — if the webview falls far behind, the reader
/// blocks on `send`, exactly as the shell would on a full PTY. Dropping the
/// sender flushes what is pending and ends the thread; join it before
/// announcing exit so no output trails the exit event.
pub(crate) fn spawn_pty_coalescer(
    mut emit: impl FnMut(String) + Send + 'static,
) -> (std::sync::mpsc::SyncSender<String>, std::thread::JoinHandle<()>) {
    use std::sync::mpsc::{sync_channel, RecvTimeoutError, TryRecvError};
    use std::time::Instant;
    let (tx, rx) = sync_channel::<String>(256);
    let handle = std::thread::spawn(move || {
        let mut last_emit = Instant::now() - PTY_EMIT_FRAME;
        loop {
            let Ok(mut batch) = rx.recv() else { break };
            let deadline = last_emit + PTY_EMIT_FRAME;
            let mut closed = false;
            while batch.len() < PTY_EMIT_MAX {
                match rx.try_recv() {
                    Ok(more) => batch.push_str(&more),
                    Err(TryRecvError::Disconnected) => { closed = true; break; }
                    Err(TryRecvError::Empty) => {
                        let now = Instant::now();
                        if now >= deadline { break; }
                        match rx.recv_timeout(deadline - now) {
                            Ok(more) => batch.push_str(&more),
                            Err(RecvTimeoutError::Timeout) => break,
                            Err(RecvTimeoutError::Disconnected) => { closed = true; break; }
                        }
                    }
                }
            }
            emit(batch);
            last_emit = Instant::now();
            if closed { break; }
        }
    });
    (tx, handle)
}

/// The sending half of a terminal's writer thread. Writes land in order, and
/// `send` never waits: the queue has no limit, because a full one could only
/// drop what was typed or hold up the window. What waits in it is what someone
/// typed or pasted, and it goes when the terminal does. The first write that
/// fails is kept and returned by the next `send`, so a broken PTY still answers
/// with an error rather than reading as delivered forever.
#[derive(Clone)]
pub(crate) struct PtyWriter {
    queue: std::sync::mpsc::Sender<Vec<u8>>,
    failed: Arc<Mutex<Option<String>>>,
}

impl PtyWriter {
    pub(crate) fn spawn(mut writer: Box<dyn Write + Send>) -> Self {
        let (queue, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        let failed = Arc::new(Mutex::new(None));
        let record = failed.clone();
        std::thread::spawn(move || {
            for bytes in rx {
                if let Err(error) = writer.write_all(&bytes).and_then(|()| writer.flush()) {
                    *record.lock().unwrap() = Some(error.to_string());
                    break;
                }
            }
        });
        Self { queue, failed }
    }

    fn failure(&self) -> Option<String> {
        self.failed.lock().unwrap().clone()
    }

    pub(crate) fn send(&self, bytes: Vec<u8>) -> Result<(), String> {
        if let Some(error) = self.failure() {
            return Err(error);
        }
        self.queue
            .send(bytes)
            .map_err(|_| self.failure().unwrap_or_else(|| "Terminal is closing".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Broken;
    impl Write for Broken {
        fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "pty gone"))
        }
        fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
    }

    /// However much is typed at a program that isn't reading, nothing waits,
    /// nothing is dropped, and it all lands in order. A stop comes last and its
    /// session is forgotten at once, so nothing could send it again.
    #[test]
    fn input_to_a_busy_program_is_kept_in_order_up_to_the_stop() {
        struct Busy { seen: std::sync::mpsc::Sender<Vec<u8>>, reads_again: std::sync::mpsc::Receiver<()> }
        impl Write for Busy {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                let _ = self.reads_again.recv();
                self.seen.send(bytes.to_vec()).unwrap();
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
        }
        let (tx, seen) = std::sync::mpsc::channel();
        let (busy, reads_again) = std::sync::mpsc::channel();
        let writer = PtyWriter::spawn(Box::new(Busy { seen: tx, reads_again }));
        let mut sent: Vec<String> = (0..2_000).map(|n| n.to_string()).collect();
        sent.push("stop".into());
        for text in &sent { writer.send(text.clone().into_bytes()).unwrap(); }
        assert!(seen.try_recv().is_err(), "the program read nothing yet");
        drop(writer);
        drop(busy);
        let got: Vec<String> = seen.iter().map(|bytes| String::from_utf8(bytes).unwrap()).collect();
        assert_eq!(got, sent);
    }

    /// A write that fails on the writer thread is reported by the next send,
    /// rather than every later write reading as delivered.
    #[test]
    fn a_failed_write_is_returned_by_the_next_send() {
        let writer = PtyWriter::spawn(Box::new(Broken));
        writer.send(b"ls\n".to_vec()).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while writer.failure().is_none() && std::time::Instant::now() < deadline { std::thread::yield_now(); }
        assert!(writer.send(b"pwd\n".to_vec()).unwrap_err().contains("pty gone"));
    }

    /// The reader is never slowed: a flood is gathered into a few emits, and
    /// dropping the sender flushes the tail before the thread ends.
    #[test]
    fn coalescer_batches_a_flood_and_flushes_on_close() {
        let out = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = out.clone();
        let (tx, handle) = spawn_pty_coalescer(move |chunk| sink.lock().unwrap().push(chunk));
        let started = std::time::Instant::now();
        for _ in 0..2000 {
            tx.send("x".repeat(1024)).unwrap();
        }
        drop(tx);
        handle.join().unwrap();
        let emitted = out.lock().unwrap();
        assert_eq!(emitted.iter().map(String::len).sum::<usize>(), 2000 * 1024);
        assert!(emitted.len() < 100, "{} emits for 2000 chunks", emitted.len());
        // ~2 MB through in well under the old 15 ms-per-chunk floor (30 s).
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    /// A lone keystroke echo after a quiet frame goes out at once.
    #[test]
    fn coalescer_emits_a_lone_chunk_without_waiting() {
        let (seen_tx, seen_rx) = std::sync::mpsc::channel::<std::time::Instant>();
        let (tx, handle) = spawn_pty_coalescer(move |_| { let _ = seen_tx.send(std::time::Instant::now()); });
        // The best of five: a busy machine can delay one, but a coalescer that
        // held a lone chunk for a frame would delay them all.
        let fastest = (0..5)
            .map(|_| {
                std::thread::sleep(std::time::Duration::from_millis(40));
                let sent = std::time::Instant::now();
                tx.send("a".into()).unwrap();
                let at = seen_rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
                at.duration_since(sent)
            })
            .min()
            .unwrap();
        assert!(fastest < std::time::Duration::from_millis(8), "{fastest:?}");
        drop(tx);
        handle.join().unwrap();
    }
}
