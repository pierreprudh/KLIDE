//! Kit's terminal look, as plain data: every screen element becomes styled
//! lines the terminal layer (`term.rs`) paints. Nothing here touches the
//! terminal, so it is all testable. Design: the "Kit in the terminal" canvas
//! (Klide Dark — sage only for the prompt, spinner and selection).
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Fg,
    Strong,
    Dim,
    Accent,
    Add,
    Del,
    Border,
}

/// Background fills: your message and code (band), diff lines, a selection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fill {
    Band,
    Add,
    Del,
    Select,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Span {
    pub text: String,
    pub tone: Tone,
    pub bold: bool,
    /// The input caret: drawn as a reversed cell.
    pub caret: bool,
    /// A fill on this span alone (inside a box, a diff line).
    pub fill: Option<Fill>,
    /// OSC 8 target (a `file://` URL), painted around the text.
    pub link: Option<String>,
    /// A provider mark (`logos::id`); `text` holds blanks of its width.
    pub image: Option<u32>,
    pub italic: bool,
    pub underline: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Line {
    pub spans: Vec<Span>,
    /// Painted across the whole row.
    pub fill: Option<Fill>,
}

pub fn span(text: impl Into<String>, tone: Tone) -> Span {
    Span { text: text.into(), tone, bold: false, caret: false, fill: None, link: None, image: None, italic: false, underline: false }
}
fn bold(text: impl Into<String>, tone: Tone) -> Span {
    Span { bold: true, ..span(text, tone) }
}

impl Line {
    pub fn new(spans: Vec<Span>) -> Self {
        Line { spans, fill: None }
    }
    pub fn blank() -> Self {
        Line::default()
    }
    fn filled(mut self, fill: Fill) -> Self {
        self.fill = Some(fill);
        self
    }
    pub fn width(&self) -> usize {
        self.spans.iter().map(|s| s.text.width()).sum()
    }
    #[cfg(test)]
    pub fn text(&self) -> String {
        self.spans.iter().map(|s| s.text.as_str()).collect()
    }
}

/// Word-wraps one line to `width` columns; continuation rows start with
/// `indent` spaces. A word longer than a row is cut by character.
pub fn wrap(line: &Line, width: usize, indent: usize) -> Vec<Line> {
    let width = width.max(indent + 8);
    if line.width() <= width {
        return vec![line.clone()];
    }
    // Split into (word-or-space, style) pieces.
    let mut pieces: Vec<Span> = Vec::new();
    for s in &line.spans {
        let mut cur = String::new();
        let mut cur_space: Option<bool> = None;
        for ch in s.text.chars() {
            let sp = ch == ' ';
            if cur_space.is_some_and(|c| c != sp) {
                pieces.push(Span { text: std::mem::take(&mut cur), ..s.clone() });
            }
            cur_space = Some(sp);
            cur.push(ch);
        }
        if !cur.is_empty() {
            pieces.push(Span { text: cur, ..s.clone() });
        }
    }
    let mut rows = vec![Line { spans: vec![], fill: line.fill }];
    let mut used = 0;
    for piece in pieces {
        let w = piece.text.width();
        let is_space = piece.text.starts_with(' ');
        if used + w <= width {
            used += w;
            rows.last_mut().unwrap().spans.push(piece);
            continue;
        }
        if is_space {
            // A break eats the space.
            rows.push(Line { spans: vec![span(" ".repeat(indent), Tone::Fg)], fill: line.fill });
            used = indent;
            continue;
        }
        if w <= width - indent {
            rows.push(Line { spans: vec![span(" ".repeat(indent), Tone::Fg)], fill: line.fill });
            used = indent + w;
            rows.last_mut().unwrap().spans.push(piece);
            continue;
        }
        // Hard-cut a long word.
        let mut chunk = String::new();
        for ch in piece.text.chars() {
            let cw = ch.width().unwrap_or(0);
            if used + cw > width {
                if !chunk.is_empty() {
                    rows.last_mut().unwrap().spans.push(Span { text: std::mem::take(&mut chunk), ..piece.clone() });
                }
                rows.push(Line { spans: vec![span(" ".repeat(indent), Tone::Fg)], fill: line.fill });
                used = indent;
            }
            chunk.push(ch);
            used += cw;
        }
        if !chunk.is_empty() {
            rows.last_mut().unwrap().spans.push(Span { text: chunk, ..piece });
        }
    }
    for row in &mut rows {
        // No trailing spaces left at a break.
        while row.spans.last().is_some_and(|s| s.text.trim().is_empty() && !s.caret) && row.spans.len() > 1 {
            row.spans.pop();
        }
    }
    rows
}

const LOGO: &str = include_str!("logo.txt");

pub struct HeaderInfo {
    pub version: String,
    pub place: String,
    pub model: String,
    /// The Provider's mark, drawn before `model`.
    pub mark: Option<u32>,
    /// `mode_line`.
    pub mode: String,
}

/// The app's two Modes (`autonomyLadder.ts`): Plan reads and proposes,
/// Work edits and runs commands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Plan,
    Work,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Mode::Plan => "Plan",
            Mode::Work => "Work",
        }
    }
}

/// What Work may do without asking: the app's Goal policies, by its names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Permission {
    /// Every edit waits for you; commands ask.
    Review,
    /// Edits apply; commands ask.
    AutoEdits,
    /// Edits and commands, no prompts.
    FullAuto,
}

impl Permission {
    /// The app's cycle: each step escalates, then wraps to reviewing.
    pub fn next(self) -> Permission {
        match self {
            Permission::Review => Permission::AutoEdits,
            Permission::AutoEdits => Permission::FullAuto,
            Permission::FullAuto => Permission::Review,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Permission::Review => "reviewing edits",
            Permission::AutoEdits => "auto-accept edits",
            Permission::FullAuto => "full auto",
        }
    }
    pub fn description(self) -> &'static str {
        match self {
            Permission::Review => "every edit waits for you",
            Permission::AutoEdits => "edits apply, commands ask",
            Permission::FullAuto => "edits and commands, no prompts",
        }
    }
}

/// The gates a Run gets: (edits reviewed, commands auto-approved). Plan
/// edits nothing and asks before any command, whatever the permission.
pub fn gates(mode: Mode, permission: Permission) -> (bool, bool) {
    match mode {
        Mode::Plan => (true, false),
        Mode::Work => (permission == Permission::Review, permission == Permission::FullAuto),
    }
}

/// How the header and notes say the mode and permission.
pub fn mode_line(mode: Mode, permission: Permission) -> String {
    match mode {
        Mode::Plan => "Plan mode  read-only, proposes".into(),
        Mode::Work => format!("Work mode  {}: {}", permission.name(), permission.description()),
    }
}

/// The start screen: the mark with who, where and how beside it.
pub fn header(info: &HeaderInfo, width: usize) -> Vec<Line> {
    let side = vec![
        Line::new(vec![bold("Kit", Tone::Strong), span(format!("  klide {}", info.version), Tone::Dim)]),
        Line::new(vec![span(info.place.clone(), Tone::Dim)]),
        Line::new(match info.mark {
            Some(id) => vec![mark(id), span(" ", Tone::Dim), span(info.model.clone(), Tone::Dim)],
            None => vec![span(info.model.clone(), Tone::Dim)],
        }),
        Line::new(vec![span(info.mode.clone(), Tone::Dim)]),
    ];
    let logo: Vec<&str> = LOGO.lines().collect();
    let logo_w = logo.iter().map(|l| l.width()).max().unwrap_or(0);
    let mut out = vec![Line::blank()];
    if width < logo_w + 48 {
        out.extend(side.into_iter().flat_map(|mut l| {
            l.spans.insert(0, span("  ", Tone::Fg));
            wrap(&l, width, 2)
        }));
    } else {
        let top = logo.len().saturating_sub(side.len()) / 2;
        for (i, art) in logo.iter().enumerate() {
            let mut spans = vec![span(format!("  {art:<logo_w$}    "), Tone::Strong)];
            if let Some(s) = i.checked_sub(top).and_then(|j| side.get(j)) {
                spans.extend(s.spans.clone());
            }
            out.push(Line::new(spans));
        }
    }
    out.push(Line::blank());
    out.extend(wrap(&Line::new(vec![span("  Try ", Tone::Dim), span("explain this project", Tone::Fg), span("   ", Tone::Dim),
        span("/", Tone::Fg), span(" commands   ", Tone::Dim), span("⇧⇥", Tone::Fg), span(" Plan or Work   ", Tone::Dim),
        span("ctrl-p", Tone::Fg), span(" permissions", Tone::Dim)]), width, 2));
    out.push(Line::blank());
    out
}

/// Your message, on the band.
pub fn user_message(text: &str, width: usize) -> Vec<Line> {
    let mut out = vec![];
    for (i, para) in text.lines().enumerate() {
        let lead = if i == 0 { span("› ", Tone::Dim) } else { span("  ", Tone::Dim) };
        let line = Line::new(vec![span(" ", Tone::Fg), lead, span(para, Tone::Strong)]).filled(Fill::Band);
        out.extend(wrap(&line, width.saturating_sub(1), 3));
    }
    out
}

/// What a person reads for a tool: `read_file` → `Read`.
pub fn tool_verb(name: &str) -> String {
    match name {
        "read_file" | "read_many" | "peek_value" => "Read".into(),
        "list_dir" | "list_files" | "list_directory" | "workspace_probe" => "List".into(),
        "search" | "grep" | "search_files" | "find_files" | "glob" | "search_code" => "Search".into(),
        "run_command" | "run_script" => "Run".into(),
        "web_fetch" | "fetch_url" => "Fetch".into(),
        "web_search" => "Search the web".into(),
        "memory_read" | "memory_search" => "Recall".into(),
        "lint" => "Lint".into(),
        other => {
            let words = other.replace('_', " ");
            let mut c = words.chars();
            c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
        }
    }
}

/// What a tool's summary says after its name: `read_file src/x.rs` → `src/x.rs`.
pub fn tool_rest<'a>(summary: &'a str, name: &str) -> &'a str {
    let first = summary.trim().lines().next().unwrap_or("");
    first.strip_prefix(name).unwrap_or(first).trim_start().trim_start_matches('›').trim()
}

/// A tool call: `Verb rest`, the verb in full colour, the rest dim.
pub fn tool_row(summary: &str, name: &str, width: usize) -> Vec<Line> {
    let rest = tool_rest(summary, name);
    let line = Line::new(vec![span("", Tone::Dim), span(tool_verb(name), Tone::Strong), span(format!(" {rest}"), Tone::Dim)]);
    wrap(&line, width, 2).into_iter().take(3).collect()
}

/// A failed tool's first line, under its row.
pub fn tool_failed(content: &str, width: usize) -> Vec<Line> {
    let first = content.lines().find(|l| !l.trim().is_empty()).unwrap_or("failed");
    let line = Line::new(vec![span("  ", Tone::Fg), span(first.trim(), Tone::Del)]);
    wrap(&line, width, 2).into_iter().take(2).collect()
}

/// What a tool returned, under its row: nothing when it worked (a failure's
/// first line when it didn't), or with `detail` (ctrl-o) the output itself,
/// capped at `max` lines.
pub fn tool_output(content: &str, ok: bool, detail: bool, width: usize, max: usize) -> Vec<Line> {
    if !detail {
        return if ok { vec![] } else { tool_failed(content, width) };
    }
    // Fences are how a tool frames its output for the model, not for a person.
    // So is read_file's "Contents of x (3 lines…)" preamble.
    let lines: Vec<&str> = content
        .trim_end()
        .lines()
        .enumerate()
        .filter(|(i, l)| !l.trim_start().starts_with("```") && !(*i == 0 && l.starts_with("Contents of ")))
        .map(|(_, l)| l)
        .collect();
    let tone = if ok { Tone::Dim } else { Tone::Del };
    if lines.iter().all(|l| l.trim().is_empty()) {
        return vec![Line::new(vec![span("  │ ", Tone::Border), span("no output", Tone::Dim)])];
    }
    let mut out: Vec<Line> = lines
        .iter()
        .take(max)
        .map(|l| Line::new(vec![span("  │ ", Tone::Border), span(clip(&l.replace('\t', "    "), width.saturating_sub(5)), tone)]))
        .collect();
    if lines.len() > max {
        out.push(Line::new(vec![span("  │ ", Tone::Border), span(format!("… {} more lines", lines.len() - max), Tone::Dim)]));
    }
    out
}

/// Reads in a row, folded into one line: `Read 3 files  a.rs, b.rs, c.rs`.
pub fn read_group(items: &[String], width: usize) -> Vec<Line> {
    if let [one] = items {
        return wrap(&Line::new(vec![span("Read", Tone::Strong), span(format!(" {one}"), Tone::Dim)]), width, 2).into_iter().take(3).collect();
    }
    let line = Line::new(vec![
        span("Read", Tone::Strong),
        span(format!(" {} files  ", items.len()), Tone::Dim),
        span(items.join(", "), Tone::Dim),
    ]);
    let mut rows = wrap(&line, width, 2);
    if rows.len() > 2 {
        rows.truncate(2);
        rows[1].spans.push(span(" …", Tone::Dim));
    }
    rows
}

/// An edit: `· Edit path +a −r`, then its hunks on the band, capped.
pub fn diff_block(path: &str, unified: &str, created: bool, width: usize, max_lines: usize) -> Vec<Line> {
    let (mut add, mut del) = (0, 0);
    for l in unified.lines() {
        if l.starts_with('+') && !l.starts_with("+++") {
            add += 1;
        } else if l.starts_with('-') && !l.starts_with("---") {
            del += 1;
        }
    }
    let verb = if created { "Create" } else { "Edit" };
    let mut out = vec![Line::new(vec![span("", Tone::Dim), span(verb, Tone::Strong), span(format!(" {path}  "), Tone::Dim),
        span(format!("+{add}"), Tone::Add), span(" ", Tone::Dim), span(format!("−{del}"), Tone::Del)])];
    let body: Vec<&str> = unified.lines().filter(|l| !l.starts_with("+++") && !l.starts_with("---")).collect();
    let inner = width.saturating_sub(6).max(20);
    for (shown, l) in body.iter().enumerate() {
        if shown == max_lines {
            out.push(Line::new(vec![span(format!("    … {} more lines", body.len() - max_lines), Tone::Dim)]));
            break;
        }
        let text: String = clip(&l.replace('\t', "    "), inner);
        let (tone, fill) = match l.chars().next() {
            Some('+') => (Tone::Add, Some(Fill::Add)),
            Some('-') => (Tone::Del, Some(Fill::Del)),
            Some('@') => (Tone::Dim, None),
            _ => (Tone::Dim, None),
        };
        out.push(Line::new(vec![span("    ", Tone::Fg), Span { fill, ..span(text, tone) }]));
    }
    out
}

fn clip(s: &str, width: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for ch in s.chars() {
        let w = ch.width().unwrap_or(0);
        if used + w > width {
            out.push('…');
            break;
        }
        used += w;
        out.push(ch);
    }
    out
}

/// One line of Kit's answer, with light Markdown: headings and **bold**
/// strong, `code` in sage, fenced code on the band.
pub fn answer_line(raw: &str, in_fence: &mut bool, width: usize) -> Vec<Line> {
    let trimmed = raw.trim_start();
    if is_fence(raw) {
        *in_fence = !*in_fence;
        return vec![];
    }
    if *in_fence {
        return vec![Line::new(vec![span("  ", Tone::Fg), span(clip(&raw.replace('\t', "    "), width.saturating_sub(3)), Tone::Fg)])
            .filled(Fill::Band)];
    }
    if let Some(h) = trimmed.strip_prefix('#') {
        let h = h.trim_start_matches('#').trim();
        let spans = inline(h).into_iter().map(|s| Span { bold: true, tone: if s.tone == Tone::Fg { Tone::Strong } else { s.tone }, ..s }).collect();
        return wrap(&Line::new(spans), width, 0);
    }
    let t = trimmed.trim_end();
    if t.len() >= 3 && ['-', '*', '_'].iter().any(|r| t.chars().all(|c| c == *r)) {
        return vec![Line::new(vec![span("─".repeat(width.min(48)), Tone::Border)])];
    }
    if let Some(q) = trimmed.strip_prefix('>') {
        let q = q.strip_prefix(' ').unwrap_or(q);
        let mut spans = vec![span("│ ", Tone::Border)];
        spans.extend(inline(q).into_iter().map(|s| if s.tone == Tone::Fg { Span { tone: Tone::Dim, ..s } } else { s }));
        return wrap(&Line::new(spans), width, 2);
    }
    let pad = raw.len() - trimmed.len();
    let digits = trimmed.chars().take_while(|c| c.is_ascii_digit()).count();
    let numbered = (1..4).contains(&digits) && (trimmed[digits..].starts_with(". ") || trimmed[digits..].starts_with(") "));
    let (lead, body, indent) = match trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("* ")).or_else(|| trimmed.strip_prefix("+ ")) {
        Some(rest) => (format!("{}• ", " ".repeat(pad)), rest, pad + 2),
        None if numbered => (format!("{}{} ", " ".repeat(pad), &trimmed[..digits + 1]), &trimmed[digits + 2..], pad + digits + 2),
        None => (String::new(), raw, 0),
    };
    let mut spans = vec![];
    if !lead.is_empty() {
        spans.push(span(lead, Tone::Dim));
    }
    spans.extend(inline(body));
    wrap(&Line::new(spans), width, indent)
}

/// A line that opens or closes a code fence.
pub fn is_fence(raw: &str) -> bool {
    raw.trim_start().starts_with("```")
}

/// Inline Markdown: `code`, **bold**, *italic* / _italic_, [links](url)
/// and ![images](path). Markers that don't close stay as typed.
fn inline(text: &str) -> Vec<Span> {
    let mut out = vec![];
    let mut plain = String::new();
    let mut i = 0;
    let flush = |plain: &mut String, out: &mut Vec<Span>| {
        if !plain.is_empty() {
            out.push(span(std::mem::take(plain), Tone::Fg));
        }
    };
    while i < text.len() {
        let rest = &text[i..];
        let prev = text[..i].chars().next_back();
        if let Some(body) = rest.strip_prefix('`') {
            if let Some(end) = body.find('`') {
                flush(&mut plain, &mut out);
                out.push(span(&body[..end], Tone::Accent));
                i += end + 2;
                continue;
            }
        }
        if let Some(body) = rest.strip_prefix("**").or_else(|| rest.strip_prefix("__")) {
            let marker = &rest[..2];
            // `__x__` around a bare name is code a model forgot to quote
            // (__init__, src/__tests__): bold needs words, at word edges.
            let words = |end: usize| {
                marker == "**"
                    || (body[..end].contains(' ')
                        && !prev.is_some_and(|p| p.is_alphanumeric() || p == '_')
                        && !body[end + 2..].starts_with(|n: char| n.is_alphanumeric() || n == '_'))
            };
            if let Some(end) = body.find(marker).filter(|e| *e > 0 && words(*e)) {
                flush(&mut plain, &mut out);
                out.extend(inline(&body[..end]).into_iter().map(|s| Span { bold: true, tone: if s.tone == Tone::Fg { Tone::Strong } else { s.tone }, ..s }));
                i += end + 4;
                continue;
            }
        }
        // *x* and _x_, not `a * b` nor snake_case.
        let m = rest.chars().next().unwrap_or(' ');
        // By character, not `rest[1..]`: an accented letter is two bytes long.
        let doubled = rest.chars().nth(1) == Some(m);
        if (m == '*' || m == '_') && !doubled && !prev.is_some_and(|p| p.is_alphanumeric() || p == m) {
            let body = &rest[1..];
            let close = body.char_indices().find(|(j, c)| {
                *c == m && *j > 0 && !body[..*j].ends_with(' ') && !body[j + 1..].starts_with(|n: char| n.is_alphanumeric() || n == m)
            });
            if let Some((end, _)) = close.filter(|_| !body.starts_with(' ')) {
                flush(&mut plain, &mut out);
                out.extend(inline(&body[..end]).into_iter().map(|s| Span { italic: true, ..s }));
                i += end + 2;
                continue;
            }
        }
        // [label](target) and ![alt](target).
        let image = rest.starts_with("![");
        if image || rest.starts_with('[') {
            let open = if image { 2 } else { 1 };
            // The label ends at its first `]`; the target's parentheses balance.
            let close = rest[open..].find(']').map(|c| c + open).filter(|c| rest[*c..].starts_with("]("));
            if let Some(close) = close {
                let mut depth = 0usize;
                let end = rest[close + 2..].char_indices().find_map(|(j, ch)| match ch {
                    '(' => { depth += 1; None }
                    ')' if depth == 0 => Some(j + close + 2),
                    ')' => { depth -= 1; None }
                    _ => None,
                });
                if let Some(end) = end {
                    let (label, target) = (&rest[open..close], rest[close + 2..end].trim());
                    flush(&mut plain, &mut out);
                    let web = target.starts_with("http://") || target.starts_with("https://");
                    let shown = if label.is_empty() { target.replace("%20", " ") } else { label.to_string() };
                    if image {
                        out.push(span("image ", Tone::Dim));
                    }
                    out.push(Span { underline: true, link: web.then(|| target.to_string()), ..span(shown.clone(), Tone::Accent) });
                    // A local target can't be clicked: say where it points.
                    if !web && target.replace("%20", " ") != shown {
                        out.push(span(format!("  {}", target.replace("%20", " ")), Tone::Dim));
                    }
                    i = i + end + 1;
                    continue;
                }
            }
        }
        let ch = rest.chars().next().unwrap();
        plain.push(ch);
        i += ch.len_utf8();
    }
    flush(&mut plain, &mut out);
    out.retain(|s| !s.text.is_empty());
    out
}

/// A Markdown table row (`| a | b |`).
pub fn is_table_row(raw: &str) -> bool {
    let t = raw.trim();
    t.starts_with('|') && t.len() > 1
}

/// A Markdown table, its columns aligned; too wide for the window, each
/// row wraps on its own instead.
pub fn table(rows: &[String], width: usize) -> Vec<Line> {
    let cells = |r: &str| -> Vec<String> {
        let t = r.trim();
        let t = t.strip_prefix('|').unwrap_or(t);
        let t = t.strip_suffix('|').unwrap_or(t);
        t.split('|').map(|c| c.trim().to_string()).collect()
    };
    let is_rule = |c: &[String]| c.iter().all(|x| !x.is_empty() && x.chars().all(|ch| matches!(ch, '-' | ':' | ' ')));
    let parsed: Vec<Vec<String>> = rows.iter().map(|r| cells(r)).collect();
    let header = parsed.len() > 1 && is_rule(&parsed[1]);
    // Only the rule under the header goes: a row of dashes later is data
    // (often "none").
    let body: Vec<&Vec<String>> = parsed.iter().enumerate().filter(|(i, _)| !(header && *i == 1)).map(|(_, c)| c).collect();
    let cols = body.iter().map(|r| r.len()).max().unwrap_or(0);
    let spans_of = |text: &str, head: bool| -> Vec<Span> {
        let spans = inline(text);
        if head { spans.into_iter().map(|s| Span { bold: true, tone: Tone::Strong, ..s }).collect() } else { spans }
    };
    let widths: Vec<usize> = (0..cols)
        .map(|i| body.iter().map(|r| r.get(i).map(|c| spans_of(c, false).iter().map(|s| s.text.width()).sum()).unwrap_or(0)).max().unwrap_or(0))
        .collect();
    let gap = 3;
    let total = widths.iter().sum::<usize>() + gap * cols.saturating_sub(1);
    let mut out = vec![];
    for (n, row) in body.iter().enumerate() {
        let head = header && n == 0;
        let mut spans = vec![];
        if total <= width {
            for (i, w) in widths.iter().enumerate() {
                let cell = spans_of(row.get(i).map(String::as_str).unwrap_or(""), head);
                let used: usize = cell.iter().map(|s| s.text.width()).sum();
                spans.extend(cell);
                if i + 1 < cols {
                    spans.push(span(" ".repeat(w - used + gap), Tone::Fg));
                }
            }
            out.push(Line::new(spans));
            if head {
                let rule: Vec<String> = widths.iter().map(|w| "─".repeat(*w)).collect();
                out.push(Line::new(vec![span(rule.join(&" ".repeat(gap)), Tone::Border)]));
            }
        } else {
            for (i, c) in row.iter().enumerate() {
                if i > 0 {
                    spans.push(span("   ", Tone::Fg));
                }
                spans.extend(spans_of(c, head));
            }
            out.extend(wrap(&Line::new(spans), width, 2));
        }
    }
    out
}

/// A plain note line (stopped, errors).
pub fn note(text: &str, tone: Tone, width: usize) -> Vec<Line> {
    wrap(&Line::new(vec![span(text, tone)]), width, 0)
}

pub const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/// The working line: what Kit is doing, for how long, how much it wrote.
pub fn spinner(frame: usize, label: &str, secs: u64, tokens: u64) -> Line {
    let written = if tokens > 0 { format!("   ↓ {} tokens", count(tokens)) } else { String::new() };
    Line::new(vec![
        span(SPINNER[frame % SPINNER.len()], Tone::Accent),
        span(format!(" {label}  {secs}s{written}   esc to stop"), Tone::Dim),
    ])
}

/// `1234` → `1.2k`.
pub fn count(n: u64) -> String {
    if n >= 1000 { format!("{:.1}k", n as f64 / 1000.0).replace(".0k", "k") } else { n.to_string() }
}

/// The rounded input box. `caret` is a char index into `text`.
pub fn input_box(text: &str, caret: usize, placeholder: &str, width: usize, focused: bool) -> Vec<Line> {
    let inner = width.saturating_sub(6).max(10);
    let border = |l: &str, r: &str| Line::new(vec![span(format!("{l}{}{r}", "─".repeat(width.saturating_sub(2))), Tone::Border)]);
    let mut rows: Vec<Vec<Span>> = vec![vec![]];
    let mut used = 0;
    let push = |rows: &mut Vec<Vec<Span>>, used: &mut usize, s: Span| {
        let w = s.text.width().max(1);
        if *used + w > inner {
            rows.push(vec![]);
            *used = 0;
        }
        *used += w;
        rows.last_mut().unwrap().push(s);
    };
    if text.is_empty() {
        if focused {
            push(&mut rows, &mut used, Span { caret: true, ..span(" ", Tone::Strong) });
        }
        rows.last_mut().unwrap().push(span(placeholder, Tone::Dim));
    } else {
        for (i, ch) in text.chars().enumerate() {
            if ch == '\n' {
                if focused && i == caret {
                    push(&mut rows, &mut used, Span { caret: true, ..span(" ", Tone::Strong) });
                }
                rows.push(vec![]);
                used = 0;
                continue;
            }
            push(&mut rows, &mut used, Span { caret: focused && i == caret, ..span(ch.to_string(), Tone::Strong) });
        }
        if focused && caret >= text.chars().count() {
            push(&mut rows, &mut used, Span { caret: true, ..span(" ", Tone::Strong) });
        }
    }
    let mut out = vec![border("╭", "╮")];
    for (i, row) in rows.into_iter().enumerate() {
        let w: usize = row.iter().map(|s| s.text.width()).sum();
        let mut spans = vec![span("│ ", Tone::Border)];
        spans.push(if i == 0 { span("› ", Tone::Accent) } else { span("  ", Tone::Fg) });
        spans.extend(row);
        spans.push(span(" ".repeat(inner.saturating_sub(w)), Tone::Fg));
        spans.push(span(" │", Tone::Border));
        out.push(Line::new(spans));
    }
    out.push(border("╰", "╯"));
    out
}

/// Hints left, run facts right.
pub fn status_line(left: &str, right: &str, width: usize) -> Line {
    status_line_marked(left, right, None, "", width)
}

/// The status line with a Provider mark between `right` and `after`.
pub fn status_line_marked(left: &str, right: &str, mark_id: Option<u32>, after: &str, width: usize) -> Line {
    let mut tail = vec![span(right, Tone::Dim)];
    if let Some(id) = mark_id {
        tail.push(mark(id));
        tail.push(span(" ", Tone::Dim));
    }
    // A narrow window clips the model and run facts rather than losing them.
    let before: usize = tail.iter().map(|s| s.text.width()).sum();
    let room = width.saturating_sub(before + 3);
    tail.push(span(if after.width() > room { clip(after, room.saturating_sub(1)) } else { after.to_string() }, Tone::Dim));
    let rw: usize = tail.iter().map(|s| s.text.width()).sum();
    // The run facts matter more than the hints when both can't fit.
    let left = if left.width() + rw + 4 > width { "" } else { left };
    let gap = width.saturating_sub(left.width() + rw + 2).max(2);
    let mut spans = vec![span(format!(" {left}"), Tone::Dim), span(" ".repeat(gap), Tone::Dim)];
    spans.extend(tail);
    Line::new(spans)
}

/// A Provider mark's cells (`logos`): blanks the screen fills with the image.
pub fn mark(id: u32) -> Span {
    Span { image: Some(id), ..span(" ".repeat(super::logos::CELLS), Tone::Fg) }
}

/// A choice list: the selected row on the soft fill with a sage `›`.
pub fn choices(items: &[String], selected: usize, width: usize) -> Vec<Line> {
    items
        .iter()
        .enumerate()
        .flat_map(|(i, label)| {
            let sel = i == selected;
            let line = Line {
                spans: vec![
                    span(if sel { " › " } else { "   " }, Tone::Accent),
                    span(format!("{}  ", i + 1), Tone::Dim),
                    span(label.clone(), if sel { Tone::Strong } else { Tone::Fg }),
                ],
                fill: sel.then_some(Fill::Select),
            };
            wrap(&line, width, 6)
        })
        .collect()
}

/// The approval group: a title, the subject on the band, the choices.
pub fn card(title: &str, subject: &[String], detail: Option<&str>, items: &[String], selected: usize, esc: &str, width: usize) -> Vec<Line> {
    let inner = width.saturating_sub(4);
    let mut body = vec![Line::new(vec![bold(title, Tone::Strong)])];
    if !subject.is_empty() || detail.is_some_and(|d| !d.trim().is_empty()) {
        body.push(Line::blank());
    }
    for s in subject.iter().take(8) {
        body.push(Line::new(vec![span(" ", Tone::Fg), span(clip(s, inner.saturating_sub(2)), Tone::Strong)]).filled(Fill::Band));
    }
    if let Some(d) = detail.filter(|d| !d.trim().is_empty()) {
        body.extend(wrap(&Line::new(vec![span(" ", Tone::Fg), span(d.trim(), Tone::Dim)]).filled(Fill::Band), inner, 1));
    }
    body.push(Line::blank());
    body.extend(choices(items, selected, inner));
    body.push(Line::blank());
    if !items.is_empty() {
        body.push(Line::new(vec![span(format!("↑↓ choose   ⏎ confirm   esc {esc}"), Tone::Dim)]));
    }
    let mut out = vec![Line::new(vec![span(format!("╭{}╮", "─".repeat(width.saturating_sub(2))), Tone::Border)])];
    for l in body {
        let w = l.width();
        let mut inside = l.spans;
        inside.push(span(" ".repeat(inner.saturating_sub(w)), Tone::Fg));
        if let Some(f) = l.fill {
            for s in &mut inside {
                s.fill = s.fill.or(Some(f));
            }
        }
        let mut spans = vec![span("│ ", Tone::Border)];
        spans.extend(inside);
        spans.push(span(" │", Tone::Border));
        out.push(Line::new(spans));
    }
    out.push(Line::new(vec![span(format!("╰{}╯", "─".repeat(width.saturating_sub(2))), Tone::Border)]));
    out
}

/// A filterable list in a group: type to narrow, ↑↓ to choose. Shows a
/// window of `rows` around the selection.
pub fn picker(title: &str, filter: &str, labels: &[(Option<u32>, String)], selected: usize, rows: usize, note: Option<&str>, width: usize) -> Vec<Line> {
    let marks = labels.iter().any(|(m, _)| m.is_some());
    let inner = width.saturating_sub(4);
    let mut body = vec![Line::new(vec![bold(title, Tone::Strong)]), Line::blank()];
    let field = if filter.is_empty() {
        vec![span(" › ", Tone::Accent), Span { caret: true, ..span(" ", Tone::Strong) }, span("type to filter", Tone::Dim)]
    } else {
        vec![span(" › ", Tone::Accent), span(filter, Tone::Strong), Span { caret: true, ..span(" ", Tone::Strong) }]
    };
    body.push(Line { spans: field, fill: Some(Fill::Band) });
    body.push(Line::blank());
    if let Some(n) = note {
        body.push(Line::new(vec![span(n, Tone::Dim)]));
    } else if labels.is_empty() {
        body.push(Line::new(vec![span("Nothing matches", Tone::Dim)]));
    } else {
        let start = selected.saturating_sub(rows / 2).min(labels.len().saturating_sub(rows));
        let end = (start + rows).min(labels.len());
        if start > 0 {
            body.push(Line::new(vec![span(format!("   ↑ {} more", start), Tone::Dim)]));
        }
        for (i, (mark, label)) in labels.iter().enumerate().take(end).skip(start) {
            let sel = i == selected;
            let mut spans = vec![span(if sel { " › " } else { "   " }, Tone::Accent)];
            if marks {
                spans.push(match mark {
                    Some(id) => self::mark(*id),
                    None => span(" ".repeat(super::logos::CELLS), Tone::Fg),
                });
                spans.push(span(" ", Tone::Fg));
            }
            let room = inner.saturating_sub(4 + if marks { super::logos::CELLS + 1 } else { 0 });
            spans.push(span(clip(label, room), if sel { Tone::Strong } else { Tone::Fg }));
            body.push(Line { spans, fill: sel.then_some(Fill::Select) });
        }
        if end < labels.len() {
            body.push(Line::new(vec![span(format!("   ↓ {} more", labels.len() - end), Tone::Dim)]));
        }
    }
    body.push(Line::blank());
    body.push(Line::new(vec![span("↑↓ choose   ⏎ pick   esc back", Tone::Dim)]));
    let mut out = vec![Line::new(vec![span(format!("╭{}╮", "─".repeat(width.saturating_sub(2))), Tone::Border)])];
    for l in body {
        let w = l.width();
        let mut inside = l.spans;
        inside.push(span(" ".repeat(inner.saturating_sub(w)), Tone::Fg));
        if let Some(f) = l.fill {
            for s in &mut inside {
                s.fill = s.fill.or(Some(f));
            }
        }
        let mut spans = vec![span("│ ", Tone::Border)];
        spans.extend(inside);
        spans.push(span(" │", Tone::Border));
        out.push(Line::new(spans));
    }
    out.push(Line::new(vec![span(format!("╰{}╯", "─".repeat(width.saturating_sub(2))), Tone::Border)]));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapping_keeps_every_row_inside_the_width() {
        let line = Line::new(vec![span("one two three four five six seven eight nine ten eleven", Tone::Fg)]);
        let rows = wrap(&line, 20, 2);
        assert!(rows.len() > 1);
        assert!(rows.iter().all(|r| r.width() <= 20), "{:?}", rows.iter().map(Line::text).collect::<Vec<_>>());
        assert!(rows[1].text().starts_with("  "));
        let long = Line::new(vec![span("x".repeat(50), Tone::Fg)]);
        assert!(wrap(&long, 20, 0).iter().all(|r| r.width() <= 20));
    }

    #[test]
    fn markdown_gets_light_styling() {
        let mut fence = false;
        let l = answer_line("Call `print_help` from **main**.", &mut fence, 80);
        let tones: Vec<_> = l[0].spans.iter().map(|s| (s.text.as_str(), s.tone)).collect();
        assert!(tones.contains(&("print_help", Tone::Accent)));
        assert!(tones.contains(&("main", Tone::Strong)));
        assert!(answer_line("```rust", &mut fence, 80).is_empty());
        assert!(fence);
        assert_eq!(answer_line("let x = 1;", &mut fence, 80)[0].fill, Some(Fill::Band));
        assert!(answer_line("- item", &mut false, 80)[0].text().starts_with("• "));
    }

    #[test]
    fn boxes_are_exactly_as_wide_as_asked() {
        for w in [40, 81, 120] {
            assert!(input_box("hello", 5, "", w, true).iter().all(|l| l.width() == w));
            assert!(input_box("", 0, "Ask Kit", w, true).iter().all(|l| l.width() == w));
            let c = card("Run this command?", &["cargo test".into()], Some("in src-tauri"), &["Yes".into(), "No".into()], 0, "no", w);
            assert!(c.iter().all(|l| l.width() == w), "{w}: {:?}", c.iter().map(|l| (l.width(), l.text())).collect::<Vec<_>>());
        }
        let caret = input_box("ab", 1, "", 40, true);
        assert!(caret[1].spans.iter().any(|s| s.caret && s.text == "b"));
    }

    #[test]
    fn status_keeps_the_run_facts() {
        let l = status_line("/ commands   ⇧⇥ mode", "Work   openrouter/deepseek/deepseek-chat   17.7k   $0.01", 60);
        assert!(l.text().contains("$0.01"));
        let narrow = status_line_marked("/ commands", "Work   ", Some(1), "mistral/mistral-medium-latest   7.7k   $0.04", 40);
        assert!(narrow.width() <= 40 && narrow.text().contains("mistral/"), "{:?}", narrow.text());
    }

    #[test]
    fn tool_rows_read_as_verbs() {
        assert_eq!(tool_row("read_file src/x.rs", "read_file", 80)[0].text(), "Read src/x.rs");
        assert_eq!(tool_row("› wc -l a.txt", "run_command", 80)[0].text(), "Run wc -l a.txt");
        assert_eq!(tool_verb("git_status"), "Git status");
    }

    #[test]
    fn picker_windows_long_lists() {
        let labels: Vec<(Option<u32>, String)> = (0..50).map(|i| (Some(1), format!("model-{i}"))).collect();
        let p = picker("Choose a model", "mod", &labels, 30, 8, None, 60);
        assert!(p.iter().all(|l| l.width() == 60));
        let text: Vec<String> = p.iter().map(Line::text).collect();
        assert!(text.iter().any(|t| t.contains("›    model-30")));
        assert!(text.iter().any(|t| t.contains("↑ 26 more")) && text.iter().any(|t| t.contains("↓ 16 more")));
    }

    #[test]
    fn markdown_lists_quotes_rules_and_tables() {
        let n = answer_line("12. twelfth item that runs long enough to wrap", &mut false, 24);
        assert!(n[0].text().starts_with("12. ") && n[1].text().starts_with("    "), "{:?}", n.iter().map(Line::text).collect::<Vec<_>>());
        assert!(answer_line("> quoted", &mut false, 40)[0].text().starts_with("│ quoted"));
        assert!(answer_line("---", &mut false, 40)[0].text().starts_with("───"));
        let rows: Vec<String> = ["| Name | Size |", "|---|--:|", "| `a.rs` | 12 |", "| bigger.rs | 1200 |"].map(String::from).to_vec();
        let t = table(&rows, 60);
        let text: Vec<String> = t.iter().map(Line::text).collect();
        assert_eq!(text[0], "Name        Size");
        assert!(text[1].starts_with("─────────   ────"));
        assert_eq!(text[2], "a.rs        12");
        assert!(table(&rows, 10).iter().all(|l| l.width() <= 10));
        let dashes: Vec<String> = ["| Name | Size |", "|---|---|", "| - | - |"].map(String::from).to_vec();
        assert_eq!(table(&dashes, 60).len(), 3);
    }

    #[test]
    fn accents_and_emoji_are_drawn_whole() {
        for text in ["Voilà", "é", "Ça marche : l'été, 日本語 🙂"] {
            assert_eq!(answer_line(text, &mut false, 80)[0].text(), text);
        }
        let l = answer_line("à *très bientôt* é", &mut false, 80);
        assert_eq!(l[0].text(), "à très bientôt é");
        assert!(l[0].spans.iter().any(|s| s.italic && s.text == "très bientôt"));
    }

    #[test]
    fn inline_markdown_reads_as_styled_text() {
        let h = answer_line("### **2. `v2 banner light.jpg`**", &mut false, 80);
        assert_eq!(h[0].text(), "2. v2 banner light.jpg");
        assert!(h[0].spans.iter().all(|s| s.bold));
        let l = answer_line("*A night scene* with snake_case and 2 * 3 * 4", &mut false, 80);
        assert_eq!(l[0].text(), "A night scene with snake_case and 2 * 3 * 4");
        assert!(l[0].spans[0].italic);
        let img = answer_line("![Dark Banner](Private/v2%20banner.png) and [docs](https://x.dev)", &mut false, 80);
        assert_eq!(img[0].text(), "image Dark Banner  Private/v2 banner.png and docs");
        assert_eq!(img[0].spans.iter().find(|s| s.text == "docs").and_then(|s| s.link.clone()).as_deref(), Some("https://x.dev"));
        assert_eq!(answer_line("a [b c", &mut false, 80)[0].text(), "a [b c");
        assert_eq!(answer_line("call __init__ in src/__tests__/a.rs, __really bold__", &mut false, 80)[0].text(), "call __init__ in src/__tests__/a.rs, really bold");
        assert_eq!(answer_line("[x] done, see [docs](https://a.dev)", &mut false, 80)[0].text(), "[x] done, see docs");
        let paren = answer_line("[Rust](https://en.wikipedia.org/wiki/Rust_(lang)) ok", &mut false, 80);
        assert_eq!(paren[0].text(), "Rust ok");
        assert_eq!(paren[0].spans[0].link.as_deref(), Some("https://en.wikipedia.org/wiki/Rust_(lang)"));
        assert_eq!(answer_line("see [main.rs](src/main.rs#L40)", &mut false, 80)[0].text(), "see main.rs  src/main.rs#L40");
    }

    #[test]
    fn tool_output_folds_unless_asked() {
        assert!(tool_output("all good", true, false, 80, 5).is_empty());
        assert_eq!(tool_output("boom\nmore", false, false, 80, 5)[0].text(), "  boom");
        let many = (0..10).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let d = tool_output(&many, true, true, 80, 4);
        assert_eq!(d.len(), 5);
        assert!(d[4].text().contains("6 more lines"));
        let g = read_group(&["a.rs".into(), "b.rs".into()], 80);
        assert_eq!(g[0].text(), "Read 2 files  a.rs, b.rs");
    }

    #[test]
    fn modes_follow_the_apps_ladder() {
        let order: Vec<Permission> = std::iter::successors(Some(Permission::Review), |p| Some(p.next())).take(4).collect();
        assert_eq!(order, [Permission::Review, Permission::AutoEdits, Permission::FullAuto, Permission::Review]);
        let work: Vec<(bool, bool)> = order[..3].iter().map(|p| gates(Mode::Work, *p)).collect();
        assert_eq!(work, [(true, false), (false, false), (false, true)]);
        // Plan asks before everything, even under full auto.
        assert_eq!(gates(Mode::Plan, Permission::FullAuto), (true, false));
    }

    #[test]
    fn diffs_count_and_cap() {
        let d = "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n+more\n";
        let lines = diff_block("src/x.rs", d, false, 80, 2);
        assert!(lines[0].text().contains("+2") && lines[0].text().contains("−1"));
        assert!(lines.last().unwrap().text().contains("more lines"));
    }

    #[test]
    fn header_fits_narrow_and_wide() {
        let info = HeaderInfo { version: "0.8.1".into(), place: "~/x  main".into(), model: "auto".into(), mark: Some(1), mode: mode_line(Mode::Work, Permission::Review) };
        assert!(header(&info, 120).iter().any(|l| l.text().contains("Kit  klide 0.8.1")));
        assert!(header(&info, 50).iter().all(|l| l.width() <= 50));
        // A narrow window wraps the side lines under themselves, not at column 0.
        let long = HeaderInfo { model: "auto  Klide picks the model   /model to change".into(), ..info };
        let narrow = header(&long, 40);
        assert!(narrow.iter().all(|l| l.width() <= 40 && (l.text().is_empty() || l.text().starts_with("  "))), "{:?}", narrow.iter().map(Line::text).collect::<Vec<_>>());
    }
}
