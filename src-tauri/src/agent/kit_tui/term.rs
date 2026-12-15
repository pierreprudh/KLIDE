//! Painting `render::Line`s, fullscreen: Kit takes the terminal's alternate
//! screen, keeps the conversation itself and draws whole frames (the
//! conversation above, the live area — spinner, input, card, status — pinned
//! to the bottom). Leaving restores the shell as it was.
use super::render::{Fill, Line, Tone};
use crossterm::{
    cursor::{Hide, MoveTo, MoveToColumn, Show},
    style::{Attribute, Color, Print, ResetColor, SetAttribute, SetBackgroundColor, SetForegroundColor},
    terminal::{self, BeginSynchronizedUpdate, Clear, ClearType, EndSynchronizedUpdate, EnterAlternateScreen, LeaveAlternateScreen},
    QueueableCommand,
};
use std::io::{self, Stdout, Write};
use unicode_width::UnicodeWidthStr;

/// Klide Dark, or the terminal's own 16 colours where 24-bit isn't offered.
struct Palette {
    truecolor: bool,
}

impl Palette {
    fn fg(&self, tone: Tone) -> Option<Color> {
        let rgb = |r, g, b| Color::Rgb { r, g, b };
        Some(match (tone, self.truecolor) {
            (Tone::Fg, true) => rgb(0xE3, 0xE6, 0xE0),
            (Tone::Strong, true) => rgb(0xF0, 0xF2, 0xEE),
            (Tone::Dim, true) => rgb(0x8C, 0x93, 0x89),
            (Tone::Accent, true) => rgb(0x8F, 0xAA, 0x97),
            (Tone::Add, true) => rgb(0x8F, 0xD4, 0x9A),
            (Tone::Del, true) => rgb(0xEE, 0x9A, 0x93),
            (Tone::Border, true) => rgb(0x35, 0x3A, 0x33),
            (Tone::Fg | Tone::Strong, false) => return None,
            (Tone::Dim | Tone::Border, false) => Color::DarkGrey,
            (Tone::Accent | Tone::Add, false) => Color::Green,
            (Tone::Del, false) => Color::Red,
        })
    }
    fn bg(&self, fill: Fill) -> Option<Color> {
        if !self.truecolor {
            return None;
        }
        let rgb = |r, g, b| Color::Rgb { r, g, b };
        Some(match fill {
            Fill::Band => rgb(0x19, 0x1C, 0x18),
            Fill::Select => rgb(0x23, 0x26, 0x1F),
            Fill::Add => rgb(0x1B, 0x2A, 0x1E),
            Fill::Del => rgb(0x2E, 0x1B, 0x1A),
        })
    }
}

pub struct Screen {
    out: Stdout,
    osc: super::osc::Osc,
    palette: Palette,
    /// The kitty keyboard protocol is on (so ⇧⏎ reads as its own key).
    enhanced: bool,
    images: super::logos::Images,
    /// Each row as last drawn, so a frame rewrites only rows that changed
    /// (no flicker, and an inline image stays put).
    drawn: Vec<Vec<u8>>,
    drawn_size: (usize, usize),
}

pub fn size() -> (usize, usize) {
    terminal::size().map(|(w, h)| (w as usize, h as usize)).unwrap_or((80, 24))
}

impl Screen {
    /// Kit's own screen (the alternate buffer): a clean page, and the shell
    /// comes back untouched on exit.
    pub fn enter(osc: super::osc::Osc) -> io::Result<Self> {
        let truecolor = matches!(std::env::var("COLORTERM").as_deref(), Ok("truecolor" | "24bit"));
        terminal::enable_raw_mode()?;
        let mut out = io::stdout();
        out.queue(EnterAlternateScreen)?
            .queue(Hide)?
            .queue(crossterm::event::EnableBracketedPaste)?
            .queue(crossterm::event::EnableMouseCapture)?;
        let enhanced = terminal::supports_keyboard_enhancement().unwrap_or(false);
        if enhanced {
            out.queue(crossterm::event::PushKeyboardEnhancementFlags(
                crossterm::event::KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES,
            ))?;
        }
        out.flush()?;
        let images = super::logos::Images::new(super::logos::Proto::detect());
        Ok(Screen { out, osc, palette: Palette { truecolor }, enhanced, images, drawn: vec![], drawn_size: (0, 0) })
    }

    pub fn leave(&mut self) {
        if self.enhanced {
            let _ = self.out.queue(crossterm::event::PopKeyboardEnhancementFlags);
        }
        let _ = self
            .out
            .queue(crossterm::event::DisableMouseCapture)
            .and_then(|o| o.queue(crossterm::event::DisableBracketedPaste))
            .and_then(|o| o.queue(Show))
            .and_then(|o| o.queue(LeaveAlternateScreen))
            .map(|_| ());
        let _ = self.out.flush();
        let _ = terminal::disable_raw_mode();
    }

    /// Whether marks can be drawn here.
    pub fn images(&self) -> bool {
        self.images.proto != super::logos::Proto::None
    }

    fn paint(&mut self, buf: &mut Vec<u8>, uploads: &mut String, line: &Line, width: usize) -> io::Result<()> {
        let mut used = 0;
        for s in &line.spans {
            let w = s.text.width();
            if used + w > width {
                break;
            }
            used += w;
            buf.queue(ResetColor)?.queue(SetAttribute(Attribute::Reset))?;
            if let Some(c) = self.palette.fg(s.tone) {
                buf.queue(SetForegroundColor(c))?;
            }
            if s.tone == Tone::Dim && !self.palette.truecolor {
                buf.queue(SetAttribute(Attribute::Dim))?;
            }
            if let Some(c) = s.fill.or(line.fill).and_then(|f| self.palette.bg(f)) {
                buf.queue(SetBackgroundColor(c))?;
            }
            if s.bold {
                buf.queue(SetAttribute(Attribute::Bold))?;
            }
            if s.italic {
                buf.queue(SetAttribute(Attribute::Italic))?;
            }
            if s.underline {
                buf.queue(SetAttribute(Attribute::Underlined))?;
            }
            if s.caret {
                buf.queue(SetAttribute(Attribute::Reverse))?;
            }
            if let Some(id) = s.image {
                uploads.push_str(&self.images.upload(id));
                // No fill behind a mark, the row's highlight included.
                buf.queue(ResetColor)?.queue(SetAttribute(Attribute::Reset))?;
                buf.queue(Print(self.images.cells(id)))?.queue(ResetColor)?.queue(MoveToColumn(used as u16))?;
                continue;
            }
            match &s.link {
                Some(url) => {
                    let (open, close) = self.osc.link(url);
                    buf.queue(Print(open))?.queue(Print(&s.text))?.queue(Print(close))?;
                }
                None => {
                    buf.queue(Print(&s.text))?;
                }
            }
        }
        if let Some(c) = line.fill.and_then(|f| self.palette.bg(f)) {
            buf.queue(ResetColor)?.queue(SetBackgroundColor(c))?.queue(Print(" ".repeat(width.saturating_sub(used))))?;
        }
        buf.queue(ResetColor)?.queue(SetAttribute(Attribute::Reset))?;
        Ok(())
    }

    /// Forget what is on screen, so the next frame paints every row
    /// (ctrl-l, after something else wrote over Kit's screen).
    pub fn repaint(&mut self) {
        self.drawn_size = (0, 0);
    }

    /// A zero-width escape sequence (OSC), written as it is.
    pub fn raw(&mut self, seq: &str) -> io::Result<()> {
        if !seq.is_empty() {
            self.out.queue(Print(seq))?;
        }
        Ok(())
    }

    /// One whole frame: the conversation fills the top, `scroll` rows up from
    /// its end, and the live area is pinned to the bottom. Returns how many
    /// rows the conversation gets, for paging.
    pub fn frame(&mut self, view: &[Line], scroll: usize, live: &[Line]) -> io::Result<usize> {
        let (w, h) = size();
        if self.drawn_size != (w, h) {
            (self.drawn, self.drawn_size) = (vec![vec![]; h], (w, h));
            self.out.queue(Clear(ClearType::All))?;
        }
        let width = w.saturating_sub(1);
        let live = &live[live.len().saturating_sub(h.saturating_sub(1).max(1))..];
        let top = h - live.len();
        let end = view.len().saturating_sub(scroll);
        let start = end.saturating_sub(top);
        let mut rows = Vec::with_capacity(h);
        let mut uploads = String::new();
        for row in 0..h {
            let mut buf = vec![];
            let line = if row < top { view.get(start + row).filter(|_| start + row < end) } else { live.get(row - top) };
            if let Some(line) = line {
                self.paint(&mut buf, &mut uploads, line, width)?;
            }
            rows.push(buf);
        }
        self.out.queue(BeginSynchronizedUpdate)?;
        self.out.queue(Print(uploads))?;
        for (row, buf) in rows.into_iter().enumerate() {
            if self.drawn.get(row) == Some(&buf) {
                continue;
            }
            self.out.queue(MoveTo(0, row as u16))?.queue(Clear(ClearType::CurrentLine))?;
            self.out.write_all(&buf)?;
            self.drawn[row] = buf;
        }
        self.out.queue(EndSynchronizedUpdate)?;
        self.out.flush()?;
        Ok(top)
    }
}

/// Raw mode must not outlive a panic: put the terminal back first.
pub fn restore_on_panic() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = terminal::disable_raw_mode();
        let mut out = io::stdout();
        let _ = out
            .queue(crossterm::event::DisableMouseCapture)
            .and_then(|o| o.queue(crossterm::event::DisableBracketedPaste))
            .and_then(|o| o.queue(Show))
            .and_then(|o| o.queue(LeaveAlternateScreen))
            .map(|_| ());
        let _ = out.write_all(b"\r\n");
        let _ = out.flush();
        previous(info);
    }));
}
