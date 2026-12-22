//! Cross-process leases for admission and durable schedule controls. File
//! locks use flock on Unix and LockFileEx on Windows and die with the owner.
use std::path::Path;
pub(crate) struct Lease {
    file: std::fs::File,
}
pub(crate) fn exclusive(path: &Path) -> Result<Lease, String> {
    lock(path, false)?.ok_or("Could not acquire the process lease".into())
}
/// Non-blocking on every host: `Ok(None)` when another process holds it.

pub(crate) fn try_exclusive(path: &Path) -> Result<Option<Lease>, String> {
    lock(path, true)
}
/// [`try_exclusive`] for a lease that readers probe with [`held`]: a probe
/// lasts microseconds, so a refusal is asked again a few times before it
/// counts as an owner. `wait` runs between two asks.
pub(crate) fn try_exclusive_past_probes(path: &Path, mut wait: impl FnMut()) -> Result<Option<Lease>, String> {
    for _ in 0..4 {
        if let Some(lease) = try_exclusive(path)? {
            return Ok(Some(lease));
        }
        wait();
    }
    try_exclusive(path)
}
/// Whether a process holds the lease at `path` now. Creates nothing. Only for
/// a reader that will not take the lease: for an instant the probe itself
/// makes `try_exclusive` answer "held", so whoever claims a probed lease goes
/// through [`try_exclusive_past_probes`].
pub(crate) fn held(path: &Path) -> bool {
    std::fs::File::open(path).is_ok_and(|file| matches!(file.try_lock_shared(), Err(std::fs::TryLockError::WouldBlock)))
}
fn lock(path: &Path, nonblocking: bool) -> Result<Option<Lease>, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path).map_err(|e| e.to_string())?;
    loop {
        let result = if nonblocking {
            file.try_lock()
        } else {
            file.lock().map_err(std::fs::TryLockError::Error)
        };
        match result {
            Ok(()) => return Ok(Some(Lease { file })),
            Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
            Err(std::fs::TryLockError::Error(e)) if e.kind() == std::io::ErrorKind::Interrupted => {
                continue
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_probe_never_costs_a_claim_but_an_owner_does() {
        let path = std::env::temp_dir().join(format!("klide-probe-{}", crate::agent::transcripts::run_id()));
        drop(exclusive(&path).unwrap());
        let file = std::fs::File::open(&path).unwrap();
        file.try_lock_shared().unwrap();
        let mut probe = Some(file);
        // A process another test starts at this instant holds a copy of the
        // probe's file until it execs, so the lock can outlive the drop.
        let lease = try_exclusive_past_probes(&path, || {
            drop(probe.take());
            std::thread::sleep(std::time::Duration::from_millis(50));
        }).unwrap();
        assert!(lease.is_some(), "the probe ended while the claim waited");
        let mut waits = 0;
        assert!(try_exclusive_past_probes(&path, || waits += 1).unwrap().is_none());
        assert_eq!(waits, 4);
        drop(lease);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn independent_openers_wait_until_the_owner_releases() {
        let path = std::env::temp_dir().join(format!(
            "klide-lock-{}",
            crate::agent::transcripts::run_id()
        ));
        assert!(!held(&path) && !path.exists(), "probing creates nothing");
        let first = exclusive(&path).unwrap();
        assert!(held(&path));
        assert!(try_exclusive(&path).unwrap().is_none());
        let (tx, rx) = std::sync::mpsc::channel();
        let p = path.clone();
        let second = std::thread::spawn(move || {
            let _lease = exclusive(&p).unwrap();
            tx.send(()).unwrap();
        });
        assert!(rx
            .recv_timeout(std::time::Duration::from_millis(50))
            .is_err());
        drop(first);
        rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
        second.join().unwrap();
        assert!(!held(&path));
        std::fs::remove_file(path).unwrap();
    }
}
