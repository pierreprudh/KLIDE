//! Provider marks in the terminal. The PNGs are the app's own logos
//! (`ProviderLogo`, dark theme), rendered by `scripts/kit-logos.mjs`; re-run
//! it when a Provider gets a new brand.
//!
//! Two image protocols cover the terminals that draw pictures:
//! - kitty graphics with Unicode placeholders (kitty, Ghostty): the image is
//!   sent once, then each cell is a placeholder character, so it redraws and
//!   clears like text.
//! - iTerm2 inline images (iTerm2, WezTerm): the image is sent where it sits.
//!
//! Anywhere else (tmux included), and with `KLIDE_IMAGES=0`, no marks.

use std::collections::HashSet;

/// (brand, PNG). An image's id is its index + 1.
const MARKS: &[(&str, &[u8])] = &[
    ("amazon-bedrock", include_bytes!("logos/amazon-bedrock.png")),
    ("amp", include_bytes!("logos/amp.png")),
    ("anthropic", include_bytes!("logos/anthropic.png")),
    ("antigravity", include_bytes!("logos/antigravity.png")),
    ("auto", include_bytes!("logos/auto.png")),
    ("azure", include_bytes!("logos/azure.png")),
    ("cerebras", include_bytes!("logos/cerebras.png")),
    ("claude-code", include_bytes!("logos/claude-code.png")),
    ("cloudflare-ai-gateway", include_bytes!("logos/cloudflare-ai-gateway.png")),
    ("codex", include_bytes!("logos/codex.png")),
    ("copilot", include_bytes!("logos/copilot.png")),
    ("cursor", include_bytes!("logos/cursor.png")),
    ("deepseek", include_bytes!("logos/deepseek.png")),
    ("factory", include_bytes!("logos/factory.png")),
    ("fireworks", include_bytes!("logos/fireworks.png")),
    ("gemini", include_bytes!("logos/gemini.png")),
    ("google-vertex", include_bytes!("logos/google-vertex.png")),
    ("groq", include_bytes!("logos/groq.png")),
    ("hermes", include_bytes!("logos/hermes.png")),
    ("huggingface", include_bytes!("logos/huggingface.png")),
    ("kimi", include_bytes!("logos/kimi.png")),
    ("llamacpp", include_bytes!("logos/llamacpp.png")),
    ("lmstudio", include_bytes!("logos/lmstudio.png")),
    ("minimax", include_bytes!("logos/minimax.png")),
    ("mistral", include_bytes!("logos/mistral.png")),
    ("mlx", include_bytes!("logos/mlx.png")),
    ("moonshot", include_bytes!("logos/moonshot.png")),
    ("ollama", include_bytes!("logos/ollama.png")),
    ("omp", include_bytes!("logos/omp.png")),
    ("openai", include_bytes!("logos/openai.png")),
    ("opencode", include_bytes!("logos/opencode.png")),
    ("openrouter", include_bytes!("logos/openrouter.png")),
    ("prime", include_bytes!("logos/prime.png")),
    ("vercel", include_bytes!("logos/vercel.png")),
    ("vibe", include_bytes!("logos/vibe.png")),
    ("xai", include_bytes!("logos/xai.png")),
    ("xiaomi-mimo", include_bytes!("logos/xiaomi-mimo.png")),
    ("zai", include_bytes!("logos/zai.png")),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Proto {
    Kitty,
    Iterm,
    None,
}

impl Proto {
    pub fn detect() -> Self {
        let var = |k: &str| std::env::var(k).ok();
        Self::from_env(
            var("KLIDE_IMAGES").as_deref() != Some("0") && var("TMUX").is_none() && var("STY").is_none(),
            var("TERM_PROGRAM").as_deref(),
            var("TERM").as_deref(),
            var("KITTY_WINDOW_ID").is_some(),
        )
    }

    fn from_env(on: bool, program: Option<&str>, term: Option<&str>, kitty: bool) -> Self {
        if !on {
            return Proto::None;
        }
        match program {
            Some("ghostty") => Proto::Kitty,
            Some("iTerm.app" | "WezTerm") => Proto::Iterm,
            _ if kitty || term == Some("xterm-kitty") || term == Some("xterm-ghostty") => Proto::Kitty,
            _ => Proto::None,
        }
    }
}

/// The mark for a brand, if Kit carries one.
pub fn id(brand: &str) -> Option<u32> {
    MARKS.iter().position(|(b, _)| *b == brand).map(|i| i as u32 + 1)
}

/// Two cells wide, one tall: square on a usual 1:2 cell.
pub const CELLS: usize = 2;

pub struct Images {
    pub proto: Proto,
    sent: HashSet<u32>,
}

impl Images {
    pub fn new(proto: Proto) -> Self {
        Images { proto, sent: HashSet::new() }
    }

    /// kitty: send the image once, as a virtual placement the placeholder
    /// cells point at. Empty when it's already there (or for iTerm2).
    pub fn upload(&mut self, id: u32) -> String {
        let Some((_, png)) = MARKS.get(id as usize - 1) else { return String::new() };
        if self.proto != Proto::Kitty || !self.sent.insert(id) {
            return String::new();
        }
        let data = super::osc::base64(png);
        let chunks: Vec<&str> = data.as_bytes().chunks(4096).map(|c| std::str::from_utf8(c).unwrap_or("")).collect();
        let mut out = String::new();
        for (i, chunk) in chunks.iter().enumerate() {
            let more = u8::from(i + 1 < chunks.len());
            if i == 0 {
                out.push_str(&format!("\x1b_Ga=T,U=1,f=100,i={id},c={CELLS},r=1,q=2,m={more};{chunk}\x1b\\"));
            } else {
                out.push_str(&format!("\x1b_Gm={more};{chunk}\x1b\\"));
            }
        }
        out
    }

    /// What fills the mark's cells. kitty: placeholders whose colour names
    /// the image; iTerm2: the image itself.
    pub fn cells(&self, id: u32) -> String {
        let Some((_, png)) = MARKS.get(id as usize - 1) else { return " ".repeat(CELLS) };
        match self.proto {
            // Row 0, columns 0 and 1 (U+0305, U+030D in kitty's diacritic table).
            Proto::Kitty => format!("\x1b[38;5;{id}m\u{10EEEE}\u{0305}\u{0305}\u{10EEEE}\u{0305}\u{030D}"),
            Proto::Iterm => format!(
                "\x1b]1337;File=inline=1;size={};width={CELLS};height=1;preserveAspectRatio=1:{}\x07",
                png.len(),
                super::osc::base64(png)
            ),
            Proto::None => " ".repeat(CELLS),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_a_protocol_per_terminal() {
        assert_eq!(Proto::from_env(true, Some("ghostty"), None, false), Proto::Kitty);
        assert_eq!(Proto::from_env(true, None, Some("xterm-kitty"), false), Proto::Kitty);
        assert_eq!(Proto::from_env(true, Some("iTerm.app"), None, false), Proto::Iterm);
        assert_eq!(Proto::from_env(true, Some("Apple_Terminal"), None, false), Proto::None);
        assert_eq!(Proto::from_env(false, Some("ghostty"), None, false), Proto::None);
    }

    #[test]
    fn every_provider_brand_has_a_mark() {
        for p in crate::providers::PROVIDERS {
            assert!(id(p.brand).is_some(), "no mark for {}: run scripts/kit-logos.mjs", p.brand);
        }
        assert!(id("auto").is_some());
    }

    #[test]
    fn kitty_uploads_once_in_chunks() {
        let mut i = Images::new(Proto::Kitty);
        let first = i.upload(1);
        assert!(first.starts_with("\x1b_Ga=T,U=1,f=100,i=1,"));
        assert!(i.upload(1).is_empty());
        assert!(Images::new(Proto::Iterm).upload(1).is_empty());
    }
}
