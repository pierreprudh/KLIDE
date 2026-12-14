//! Painting `render::Line`s. Kit draws inline, like a shell: finished output
//! is printed once and scrolls into the terminal's own scrollback (so search,
//! copy and scroll work as usual), and only the live area at the bottom
//! (spinner, input, card, status) is redrawn in place.
use super::render::{Fill, Line, Tone};
use crossterm::{
    cursor::{Hide, MoveToColumn, MoveUp, Show},
    style::{Attribute, Color, Print, ResetColor, SetAttribute, SetBackgroundColor, SetForegroundColor},
    terminal::{self, Clear, ClearType},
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
    /// Rows the live area occupies now; the cursor sits on its last row.
    live_rows: u16,
    /// The kitty keyboard protocol is on (so ⇧⏎ reads as its own key).
    enhanced: bool,
}

pub fn size() -> (usize, usize) {
    terminal::size().map(|(w, h)| (w as usize, h as usize)).unwrap_or((80, 24))
}

impl Screen {
    pub fn enter(osc: super::osc::Osc) -> io::Result<Self> {
        let truecolor = matches!(std::env::var("COLORTERM").as_deref(), Ok("truecolor" | "24bit"));
        terminal::enable_raw_mode()?;
        let mut out = io::stdout();
        out.queue(Hide)?.queue(crossterm::event::EnableBracketedPaste)?;
        let enhanced = terminal::supports_keyboard_enhancement().unwrap_or(false);
        if enhanced {
            out.queue(crossterm::event::PushKeyboardEnhancementFlags(
                crossterm::event::KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES,
            ))?;
        }
        out.flush()?;
        Ok(Screen { out, osc, palette: Palette { truecolor }, live_rows: 0, enhanced })
    }

    pub fn leave(&mut self) {
        let _ = self.clear_live();
        if self.enhanced {
            let _ = self.out.queue(crossterm::event::PopKeyboardEnhancementFlags);
        }
        let _ = self.out.queue(crossterm::event::DisableBracketedPaste).and_then(|o| o.queue(Show)).map(|_| ());
        let _ = self.out.flush();
        let _ = terminal::disable_raw_mode();
    }

    fn clear_live(&mut self) -> io::Result<()> {
        if self.live_rows > 0 {
            self.out.queue(MoveToColumn(0))?;
            if self.live_rows > 1 {
                self.out.queue(MoveUp(self.live_rows - 1))?;
            }
            self.out.queue(Clear(ClearType::FromCursorDown))?;
            self.live_rows = 0;
        }
        Ok(())
    }

    fn paint(&mut self, line: &Line, width: usize) -> io::Result<()> {
        let mut used = 0;
        for s in &line.spans {
            let w = s.text.width();
            if used + w > width {
                break;
            }
            used += w;
            self.out.queue(ResetColor)?.queue(SetAttribute(Attribute::Reset))?;
            if let Some(c) = self.palette.fg(s.tone) {
                self.out.queue(SetForegroundColor(c))?;
            }
            if s.tone == Tone::Dim && !self.palette.truecolor {
                self.out.queue(SetAttribute(Attribute::Dim))?;
            }
            if let Some(c) = s.fill.or(line.fill).and_then(|f| self.palette.bg(f)) {
                self.out.queue(SetBackgroundColor(c))?;
            }
            if s.bold {
                self.out.queue(SetAttribute(Attribute::Bold))?;
            }
            if s.caret {
                self.out.queue(SetAttribute(Attribute::Reverse))?;
            }
            match &s.link {
                Some(url) => {
                    let (open, close) = self.osc.link(url);
                    self.out.queue(Print(open))?.queue(Print(&s.text))?.queue(Print(close))?;
                }
                None => {
                    self.out.queue(Print(&s.text))?;
                }
            }
        }
        if let Some(c) = line.fill.and_then(|f| self.palette.bg(f)) {
            self.out.queue(ResetColor)?.queue(SetBackgroundColor(c))?.queue(Print(" ".repeat(width.saturating_sub(used))))?;
        }
        self.out.queue(ResetColor)?.queue(SetAttribute(Attribute::Reset))?;
        Ok(())
    }

    /// A zero-width escape sequence (OSC), written as it is.
    pub fn raw(&mut self, seq: &str) -> io::Result<()> {
        if !seq.is_empty() {
            self.out.queue(Print(seq))?;
        }
        Ok(())
    }

    /// Print finished lines above the live area, into scrollback.
    pub fn commit(&mut self, lines: &[Line]) -> io::Result<()> {
        if lines.is_empty() {
            return Ok(());
        }
        self.clear_live()?;
        let width = size().0.saturating_sub(1);
        for l in lines {
            self.paint(l, width)?;
            self.out.queue(Print("\r\n"))?;
        }
        Ok(())
    }

    /// Redraw the live area; it never grows past the screen.
    pub fn live(&mut self, lines: &[Line]) -> io::Result<()> {
        self.clear_live()?;
        let (w, h) = size();
        let width = w.saturating_sub(1);
        let keep = lines.len().min(h.saturating_sub(1).max(1));
        let shown = &lines[lines.len() - keep..];
        for (i, l) in shown.iter().enumerate() {
            if i > 0 {
                self.out.queue(Print("\r\n"))?;
            }
            self.paint(l, width)?;
        }
        self.live_rows = shown.len() as u16;
        self.out.flush()
    }
}

/// Raw mode must not outlive a panic: put the terminal back first.
pub fn restore_on_panic() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = terminal::disable_raw_mode();
        let mut out = io::stdout();
        let _ = out.queue(crossterm::event::DisableBracketedPaste).and_then(|o| o.queue(Show)).map(|_| ());
        let _ = out.write_all(b"\r\n");
        let _ = out.flush();
        previous(info);
    }));
}
