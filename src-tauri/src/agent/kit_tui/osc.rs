//! Operating System Commands: the escape sequences terminals and the tools
//! around them read, so Kit fits into whatever hosts it (docs/KLIDE_RUN.md,
//! "Terminal integration"). A terminal that doesn't know one ignores it.
//!
//! - OSC 0      window / tab title
//! - OSC 9;4    progress indicator while Kit works (Windows Terminal, Ghostty, WezTerm, ConEmu)
//! - OSC 9/777  desktop notification when a run ends or waits for you
//! - OSC 133    prompt / output marks, for jump-to-prompt and per-command status
//! - OSC 8      file paths as links
//! - OSC 52     `/copy`: the last answer to the clipboard
//!
//! `KLIDE_OSC=0` turns every one off.

const ST: &str = "\x1b\\";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Notify {
    /// iTerm2, WezTerm, Windows Terminal, Ghostty: `OSC 9 ; text`.
    Nine,
    /// foot, urxvt, Ghostty: `OSC 777 ; notify ; title ; body`.
    SevenSevenSeven,
    None,
}

#[derive(Clone, Debug)]
pub struct Osc {
    on: bool,
    notify: Notify,
    /// iTerm2 reads every `OSC 9` as a notification, progress included.
    progress: bool,
}

impl Osc {
    pub fn detect() -> Self {
        let var = |k: &str| std::env::var(k).unwrap_or_default();
        Self::from_env(&var("KLIDE_OSC"), &var("TERM_PROGRAM"), &var("TERM"), !var("WT_SESSION").is_empty())
    }

    fn from_env(flag: &str, program: &str, term: &str, windows_terminal: bool) -> Self {
        let on = !matches!(flag, "0" | "off" | "false") && term != "dumb";
        let program = program.to_ascii_lowercase();
        let notify = if program.contains("iterm") || program.contains("wezterm") || program.contains("ghostty") || windows_terminal {
            Notify::Nine
        } else if term.starts_with("foot") || term.contains("rxvt") {
            Notify::SevenSevenSeven
        } else {
            Notify::None
        };
        Osc { on, notify, progress: !program.contains("iterm") }
    }

    #[cfg(test)]
    fn off() -> Self {
        Osc { on: false, notify: Notify::None, progress: false }
    }

    fn wrap(&self, body: String) -> String {
        if self.on { format!("\x1b]{body}{ST}") } else { String::new() }
    }

    pub fn title(&self, text: &str) -> String {
        self.wrap(format!("0;{}", clean(text)))
    }

    /// `Some(true)`: working, indeterminate. `Some(false)`: error. `None`: clear.
    pub fn progress(&self, state: Option<bool>) -> String {
        if !self.progress {
            return String::new();
        }
        self.wrap(match state {
            Some(true) => "9;4;3;0".into(),
            Some(false) => "9;4;2;100".into(),
            None => "9;4;0;0".into(),
        })
    }

    pub fn notify(&self, title: &str, body: &str) -> String {
        match self.notify {
            Notify::Nine => self.wrap(format!("9;{}: {}", clean(title), clean(body))),
            Notify::SevenSevenSeven => self.wrap(format!("777;notify;{};{}", clean(title).replace(';', ","), clean(body).replace(';', ","))),
            Notify::None => String::new(),
        }
    }

    /// OSC 133: A prompt starts, B input starts, C output starts, D;n done.
    pub fn mark(&self, mark: Mark) -> String {
        self.wrap(match mark {
            Mark::PromptStart => "133;A".into(),
            Mark::InputStart => "133;B".into(),
            Mark::OutputStart => "133;C".into(),
            Mark::Done(code) => format!("133;D;{code}"),
        })
    }

    /// A clickable path. Opening and closing halves around the visible text.
    pub fn link(&self, url: &str) -> (String, String) {
        if !self.on {
            return (String::new(), String::new());
        }
        (format!("\x1b]8;;{}{ST}", clean(url)), format!("\x1b]8;;{ST}"))
    }

    pub fn clipboard(&self, text: &str) -> String {
        self.wrap(format!("52;c;{}", base64(text.as_bytes())))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mark {
    PromptStart,
    InputStart,
    OutputStart,
    Done(i32),
}

/// No control characters inside a sequence: they would end it early.
fn clean(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).collect()
}

/// `file://` URL for a workspace path, percent-encoding what a URL can't hold.
pub fn file_url(root: &std::path::Path, path: &str) -> String {
    let full = if std::path::Path::new(path).is_absolute() { std::path::PathBuf::from(path) } else { root.join(path) };
    let mut out = String::from("file://");
    out.push_str(&hostname());
    for b in full.to_string_lossy().bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: gethostname writes at most buf.len() bytes into the live buffer.
        if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(0);
            return String::from_utf8_lossy(&buf[..end]).into_owned();
        }
    }
    String::new()
}

fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sequences_are_well_formed_and_can_be_turned_off() {
        let o = Osc::from_env("", "ghostty", "xterm-ghostty", false);
        assert_eq!(o.title("Kit · KIDE"), "\x1b]0;Kit · KIDE\x1b\\");
        assert_eq!(o.progress(Some(true)), "\x1b]9;4;3;0\x1b\\");
        assert_eq!(o.mark(Mark::Done(0)), "\x1b]133;D;0\x1b\\");
        assert_eq!(o.notify("Kit", "done\x07"), "\x1b]9;Kit: done\x1b\\");
        let off = Osc::from_env("0", "ghostty", "xterm", false);
        assert!(off.title("x").is_empty() && off.mark(Mark::PromptStart).is_empty() && off.link("u").0.is_empty());
        assert!(Osc::off().clipboard("x").is_empty());
    }

    #[test]
    fn iterm_gets_notifications_but_no_progress() {
        let o = Osc::from_env("", "iTerm.app", "xterm-256color", false);
        assert!(o.progress(Some(true)).is_empty());
        assert!(!o.notify("Kit", "waiting").is_empty());
        assert_eq!(Osc::from_env("", "Apple_Terminal", "xterm-256color", false).notify("a", "b"), "");
        assert!(Osc::from_env("", "", "foot", false).notify("a", "b").starts_with("\x1b]777;notify;"));
    }

    #[test]
    fn clipboard_is_base64_and_urls_are_encoded() {
        assert_eq!(base64(b"Kit"), "S2l0");
        assert_eq!(base64(b"Ki"), "S2k=");
        assert_eq!(base64(b"K"), "Sw==");
        let url = file_url(std::path::Path::new("/a b"), "src/x.rs");
        assert!(url.starts_with("file://") && url.ends_with("/a%20b/src/x.rs"), "{url}");
    }
}
