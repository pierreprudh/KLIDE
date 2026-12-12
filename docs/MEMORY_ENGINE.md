# Klide Memory Engine

Klide owns the memory system. It does not delegate storage, retrieval, review,
or learning policy to an external provider. MCP is an interoperability adapter
that lets Delegate CLIs reach the same engine; Kit and Missions use the Rust
domain directly.

## Product promise

Every agent running through Klide can recover reviewed project knowledge, show
where that knowledge came from, and propose new learning without silently
turning model output into durable fact.

The engine distinguishes three products that are often collapsed into one:

| Layer | Meaning | Authority |
|---|---|---|
| Run memory | Immutable evidence and summaries from a Run | Transcript + Run evidence |
| Project Memory | Reviewed decisions, facts, conventions, failures, patterns, and handoffs | `.klide/memory/*.md` |
| Skill | Reviewed procedure the agent should follow | Workspace Skill files |

## Ownership boundary

The Rust core owns:

- the versioned memory schema;
- Workspace-rooted Markdown persistence;
- deterministic local retrieval;
- review state and supersession;
- provenance back to Runs, Transcripts, commits, and files;
- the native Harness capability;
- the future MCP server adapter.

React owns presentation and draft review. It may request operations through
typed commands, but it does not rank memories or become a second memory engine.

An index is always derived. Markdown stays authoritative and readable without
Klide. The first retrieval implementation scans those files directly. A later
SQLite FTS or local-embedding index may accelerate the same contract, but must
be rebuildable from Markdown.

## Recall lifecycle

1. A Run emits an append-only Transcript and evidence.
2. A model may generate a memory draft from that evidence.
3. The user accepts, edits, merges, or rejects the draft.
4. Accepted knowledge is written as reviewed Project Memory.
5. Plan and Goal Runs search that memory through native Harness Tools.
6. Tool calls and returned provenance land in the Transcript.
7. A future embedded MCP server exposes the same Rust functions to Delegates.

## Trust invariants

1. A draft is not Project Memory.
2. Crossing `memory_write` is the durable review boundary; written entries are
   stamped `reviewed` by Rust regardless of renderer input.
3. Normal recall excludes `superseded` and `stale` entries.
4. Every durable entry can carry source references. Retrieval returns them in
   Tool metadata rather than flattening away provenance.
5. Memory reads have their own `ReadProjectMemory` capability. A Transcript
   never mislabels them as Workspace-file reads or Conversation-history reads.
6. Memory ids are plain components. Reads cannot traverse outside
   `.klide/memory/`.
7. No external service, network request, or remote account is required.

## PR sequence

### PR 1 — Memory engine foundation

This slice establishes the contract:

- schema v1 with kinds, review state, tags, provenance, and supersession;
- deterministic offline search with kind filters and inactive-memory policy;
- native `memory_search` and `memory_read` Tools in Plan and Goal;
- `read_project_memory` capability recorded on Tool events;
- JSON Schemas, architecture documentation, and website-ready SVGs;
- Rust round-trip, ranking, security, capability, and registry tests.

New Plan and Goal conversations now receive a bounded reviewed-memory snapshot
from the Rust Harness. Up to five whole records fit in a 3,200-byte prompt
budget (approximately 800 tokens using the Harness estimator). Query-term
overlap ranks relevant entries; conventions are eligible without a query match.
Oversized entries are skipped rather than truncated. Explicit recall remains
available for deeper evidence.

The ContextSnapshot records the exact prompt, estimated cost, and full entry
versions with provenance. Continuations and process restarts reuse that recorded
snapshot, never reselect from changed files. Older conversations without a
snapshot retain their existing behavior. Chat mode, or disabling either memory
recall Tool, suppresses automatic recall. Renderer-supplied memory is ignored.
Snapshot text is JSON-quoted historical knowledge, subordinate to the current
user request. Token counts are estimates, not tokenizer-enforced limits.

### PR 2 — Recall evidence and review UX

- add typed `MemoryRecalled`, `MemoryDrafted`, and `MemoryPublished` events;
- show recalled memories in the Context snapshot and Mission Control;
- add bounded pre-run recall behind a per-Workspace setting;
- show source, match reason, token cost, and active/stale state in Memory.

### PR 3 — Embedded MCP server

Shipped read slice: `memory_search` and `memory_read` are exposed on the existing
`klide mcp coordination` server, through the authenticated Workspace-bound bridge.
They reuse native schemas, execution, inactive filtering and provenance. Hermes
ACP Focus turns receive session-specific wiring alongside existing supported
Delegates. Resource subscriptions and a separate `klide mcp memory` entry point
remain planned; no MCP publication operation is exposed.

- add `klide mcp memory` over stdio;
- expose the same `memory_search` and `memory_read` domain operations;
- register the server per Delegate adapter without global configuration drift;
- keep secrets and Workspace selection inside Klide;
- add protocol conformance and Delegate round-trip tests.

Kit and Missions continue calling Rust directly. The MCP process is an adapter,
not the owner and not a loopback dependency.

### PR 4 — Local consolidation and Skill learning

Started 2026-12-11: Memory → **Tidy up** (`memory/tidy.rs`) proposes duplicate
merges and stale retirements for review; see `docs/RUN_LIMITS.md` §4.

- propose duplicate merges and stale/superseded transitions;
- link contradictions to their evidence;
- distill repeated reviewed patterns into Skill drafts;
- run consolidation locally through the selected Ollama or MLX model;
- require review before changing durable memory or Skills.

## Success criteria

The system is successful when a user can answer these questions without reading
raw agent output:

- What prior knowledge influenced this Run?
- Why did that memory match?
- Which Run, Transcript, commit, or file supports it?
- Is it reviewed, stale, or superseded?
- What new learning is waiting for my approval?

## Memory panel upgrade — remaining work

The Memory panel is the user-facing home for the remaining Hermes-inspired
learning features:

- inspect each Conversation's frozen recall, including entry versions, sources,
  match reasons, and estimated context cost;
- review memory proposals from the shared native/MCP `memory_propose` Tool (file evidence shipped);
- review bounded background learning that extracts corrections, decisions,
  failures, and successful patterns from Run evidence;
- accept, edit, or reject proposed merges and contradictions while preserving
  superseded entries and their provenance;
- review reusable Skill drafts alongside memory drafts, with a distinct
  procedure type;
- configure Workspace recall and learning budgets and local-model idle review.

The panel presents and reviews these operations. The Rust memory engine and
Harness continue owning persistence, retrieval, proposal validation, and
background execution. This upgrade is planned; the shipped slice is bounded
pre-conversation recall.

## Quiet learning inbox

Automatic handoff drafting in the AI panel is replaced by selective lesson
extraction. Completed native Plan/Goal turns with tool activity or an explicit
learning signal can make one extraction call over at most 12 recent messages
and 12,000 characters. The model returns zero to two lessons. Each must include
a supporting quote present in the supplied evidence and a future-use rationale.
Malformed responses, routine handoffs, and oversized lessons are discarded.

Pending automatic drafts are capped at ten per Workspace. Exact normalized
lesson duplicates are suppressed against pending drafts and reviewed entries;
dismissed lessons are remembered (up to 100 per Workspace). Automatic drafts
expire after 30 days; manual drafts and published knowledge do not expire. A
quiet count on the Memory entry point replaces per-turn draft notifications.
The panel shows the rationale, evidence quote, and source Run before Keep or
Dismiss; fields remain editable. No automatic durable publication occurs.

This uses the existing panel-driven extraction path, not a new Harness loop.
Semantic duplicate/contradiction detection, transcript-backed Rust proposals,
idle scheduling, and Skill proposal review remain future engine work. File-backed
Rust proposals are shipped as described below. The quote check grounds proposals but does not certify
the truth of an assistant claim.

## Agent-authored memory proposals (2026-10-19)

Native Plan/Work Runs and authenticated Delegate MCP sessions can call
`memory_propose`. Both doors reuse the native registry schema and Rust operation.
The tool requires a reusable lesson (decision, convention, fact, failure, or
pattern), a future-use rationale, and an exact quote from a non-secret Workspace
file. Klide verifies that quote against a bounded Agent read, captures its file
hash, and stamps the calling Run id. File evidence is the initial supported
source; transcript-only lessons still use the existing lesson extraction inbox.
An exact quote establishes provenance, not the truth of the proposed lesson.

Pending proposals are stored separately under `.klide/memory-proposals/`, with
atomic private writes and a cross-process lock. Linked worktrees share the main
checkout's review inbox; evidence is read from the originating worktree. Pending
proposals never enter `.klide/memory/` or normal recall. The inbox caps pending
agent proposals at ten, expires them after thirty days, deduplicates repeated
lessons and remembers the most recent hundred dismissals and publications.

The Memory panel combines these proposals with legacy local drafts. Keep can
edit the lesson before publishing a reviewed entry with its captured evidence
and host-stamped provenance; Dismiss suppresses the lesson. Only human-facing
IPC exposes review/publication. Neither native agents nor MCP get a publication
Tool. Rust-owned proposal persistence and `memory_propose` are shipped; semantic
consolidation, transcript evidence, idle scheduling and Skill proposals remain
future work.

Hermes recall was verified in the actual ACP-capable KIDE app on 2026-10-19:
`mcp__klide__memory_search` found a reviewed synthetic convention and
`mcp__klide__memory_read` returned its distinct label and source Run reference.
The earlier release bundle predating ACP did not expose these tools.
