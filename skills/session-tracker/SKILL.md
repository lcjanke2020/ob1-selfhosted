---
name: session-tracker
description: "Use when starting, resuming, or wrapping up an agent/coding work session — and on cues like \"where did I leave off\", \"resume the X work\", \"what's awaiting review\", \"save this session\", \"what was I doing on this branch\". Captures and restores structured session state via Open Brain's session_* MCP tools. State lives in Open Brain's canonical `sessions` store; TOML front matter is the interchange format."
---

# Session Tracker

For capturing, resuming, and lifecycle-managing **agent work sessions** in Open
Brain via its `session_*` MCP tools. A _session_ is the structured work-log of
one coding/agent task — repo, branch, goal, what's left, what's blocking — so
any agent on any machine can pick the thread back up later.

This skill is the **usage contract**; the MCP tools (registered by
`server/mcp-server.ts` in this repo, schema in `db/04-sessions.sql`) are the
mechanism. The schema and behaviour below were verified against live round-trips
of the as-built tools, not a design sketch — author to _this_.

## When to use

- A work session is **starting**, being **resumed**, or being **wrapped up**.
- Resume cues: "where did I leave off", "resume the X work", "what was I doing
  on `<branch>`", "what's awaiting review / still blocked".
- Save cues: "save this session", "snapshot where we are before I stop".

**Sessions vs `thoughts`.** Sessions are a _structured work-log of a
coding/agent task_ (this skill). `thoughts` capture is _free-form memory_
(notes, facts, ideas). Don't put session data into `thoughts`, and don't log
free-form memories as sessions.

**Thought provenance stays separate.** This skill calls `session_*` tools and
does not populate `capture_thought` provenance from session fields. When an
agent independently captures a reusable thought during a session, that separate
call should provide the known caller-asserted `author` / `agent` / `repo` /
`branch` values and omit unknowns; the server keeps them distinct from verified
transport identity. See
[`docs/thought-provenance.md`](../../docs/thought-provenance.md).

## Save cadence

Loading this skill or reading a session does not itself require a write. Treat
Open Brain as a checkpoint index; the harness transcript usually retains the
intervening work, subject to the
[resumable-handle verification rules](#the-resumable-handle-session_id).

Count **substantive user/assistant turns** for the current work session: one
user request and the assistant's work responding to it, regardless of tool
calls, progress messages, or automatic continuations. A turn is substantive when
actual task work happened on the machine, or the goal, decisions, blockers, or
next actions changed. Bookkeeping-only turns (lookups/status queries that change
no session context, or explicit saves without new task work) do not advance the
counter. Pure greetings, thanks, and goodbyes neither advance the counter nor
trigger a save. An assistant final response ends a turn; it does not necessarily
end the work session.

- Save at the end of each of the first three substantive turns.
- Then save every third substantive turn: **6, 9, 12, …**. Between checkpoints,
  retain changes in working context rather than issuing session writes.
- Honor an explicit user request to save immediately, even off cadence or with
  no new work. Explicit requests take precedence over the greeting/goodbye no-op
  rules. They do not reset the regular counter.
- Save the **final significant turn** when finishing the task, handing off,
  pausing for review, or stopping on a blocker. Include the current state and
  what comes next. If an ending becomes apparent later, flush any still-unsaved
  substantive work once; do not rewrite an already-current record for a goodbye
  alone.
- Coalesce coinciding triggers into one write using the latest state. A commit,
  test run, tool result, or ordinary plan adjustment does not independently
  force an off-cadence save while work continues. A pure lookup or status query
  does not force a write either.

Keep the number of completed substantive turns and pending changes in working
context. Continue a counter only when its exact value was explicitly carried
forward in the conversation or local handoff, including a compaction summary; do
not infer a count from a prose recap. Resuming, context compaction, and tool
calls do not reset a known counter. If the count is missing or uncertain, even
after compaction within the same conversation, restart at turn 1 for the
continuing work without creating a new session record. This repeats the first
three checkpoints before returning to every-third-turn saves.

Do not add schema fields or perform an extra Open Brain write, lookup, or full
transcript scan just to maintain or reconstruct the counter. Recover the
existing record's `id` and scope through the normal resume path before saving.

Distinguish a definite rejection (known not to have committed) from an unknown
save outcome. For a definite rejection, retain pending changes and report the
failure. Retry when the cause is resolved, on the next scheduled checkpoint, or
when explicitly asked; avoid a per-turn retry loop.

For an unknown outcome from either `session_capture` or `session_update_status`
(timeout, transport error, or lost response), reconcile in the original scope
before any retry. Use `session_lookup` with the known `id`; if the initial
capture's ID was never received, use branch lookup or `session_search` to
recover the matching record's `id` and current structured state. Verify the
match against the known work-thread context; a branch/search hit alone is not
proof. If the intended state is already stored, skip the retry. Any necessary
recapture uses the recovered ID and the full replacement contract, including all
pending changes; use a status-only update only when status is the sole pending
change. If reconciliation cannot establish the outcome or matching record,
retain pending work and report the uncertainty without blindly writing again. A
missing search result does not establish that the write was rejected.

An unverified save is not a confirmed checkpoint. Cadence never licenses
inventing a resumable handle or claiming an unsaved change is stored.

## Mental model

- The **OB1 Postgres `sessions` store is canonical** — there is no second
  on-disk artifact. Durability is OB1's `pg_dump` backup path, not a separate
  replication system. Mutate sessions only through the `session_*` tools, never
  raw SQL.
- **TOML front matter is the input format** to `session_capture`: a flat TOML
  document wrapped in `+++` delimiter lines (a `+++` before and after the TOML).
  Assemble it from the live working context and capture it — you do **not** need
  to keep it on disk.
- **`raw_toml` is historical input, not canonical state.** `session_lookup`
  returns the verbatim document supplied to the most recent `session_capture`,
  but it may differ from current structured fields (for example, after
  `session_update_status`). Treat the structured fields as authoritative and
  never use `raw_toml` as a recapture template; assemble recapture TOML fresh
  from `session_lookup`'s current structured record plus live context.
- **Where the `id` lives between sessions.** With no file to hold it, the
  returned integer `id` still needs a home so a later capture _updates_ the same
  row instead of minting a duplicate. The primary path is re-discovery:
  `session_lookup(branch="…")` or `session_search(query=…)`, then read the `id`
  off the record and write it into the TOML you re-capture. Optionally stash the
  `id` in agent project memory for the active work-thread. Either way, **always
  recover the `id` before re-capturing** — see Capturing.

## Front-matter schema (authoring reference)

The schema is **flat** — a single TOML document between `+++` delimiter lines.
Group fields with `#` comments for readability; they round-trip.

**Fields you author** (all optional unless noted):

| Group            | Keys                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity         | `agent`, `agent_version`, `harness`                                                                                                                                       |
| Where            | `machine`, `working_dir`, `repo_url`, `branch`, `head`, `worktree`                                                                                                        |
| When             | `started_at`, `last_update`, `ended_at`, `session_date`                                                                                                                   |
| What             | `title`, `goal`, `status` (enum), `tags`, `linked_issues`, `related_sessions`, `next_actions`, `blockers`                                                                 |
| Prose            | `summary`, `resume_context` (TOML `"""…"""` multiline)                                                                                                                    |
| Memory scope     | `workspace_id`, `project_id`, `visibility` (`personal \| project \| workspace`)                                                                                           |
| Artifacts        | `[[artifacts]]` array-of-tables — `kind` + `title` required, `detail` optional (see below)                                                                                |
| Upsert key       | `id` (integer) — **only ever the value the server returned** (see Capturing)                                                                                              |
| Resumable handle | `session_id` — optional, free-form, nullable; the _harness conversation id_ for re-opening the chat transcript later (see _The resumable handle_ below). **NOT** the key. |

Every ordinary string-valued scalar must use TOML string syntax, including
identity, location, prose, status, scope, and resumable-handle fields. The
parser does not coerce numbers or booleans into strings. Session time fields
also accept TOML date literals, timezone-qualified TOML datetime literals, or
quoted timezone-qualified ISO-8601 strings.

`tags`, `linked_issues`, `related_sessions`, `next_actions`, and `blockers` are
**arrays of quoted strings** (`key = ["..."]`) — write the bare key, never
`key[]`, and never supply a scalar or a non-string element. `related_sessions`
is free-form in meaning (point at other sessions by their integer `id` encoded
as strings, such as `["42", "57"]`): the server stores those strings verbatim
and never validates or joins on them; it is not a foreign-key reference.

- **`status` enum:** `active | awaiting_review | blocked | done | abandoned`.
- **Timestamps** are ISO-8601. Date-only (`"2026-06-08"`) is accepted and
  expanded to midnight UTC; full timestamps must carry `Z` or an explicit
  numeric offset. Bare TOML datetime literals normalize to UTC during parsing,
  and persisted structured timestamp fields represent instants rather than
  preserving the authored spelling; `raw_toml` preserves that original text. A
  timestamp supplied for `session_date` stores its UTC calendar date.
- **Embedded-for-search content** is `title` / `goal` / `summary` /
  `resume_context`; the server indexes the complete selected source as passages
  and re-embeds when its full-source hash or model contract changes. One session
  remains one canonical record; artifacts and list fields are stored but not
  embedded. See [embedding limits and recovery](../../docs/embedding-limits.md).

**Server-stamped — never author these:** `owner_subject`, `source`,
`source_node`, `content_hash`, `created_at`, `updated_at`. The server sets
identity/provenance from the authenticated transport — don't write it by hand.
Unknown top-level TOML fields are rejected, not ignored; a misspelled workspace
must never become omitted scope. The retired `ingested_path` and
`needs_file_sync` fields are also rejected. Never reuse returned `raw_toml`;
rebuild a refresh from current structured fields and live context.

**Memory scope.** Omitted `workspace_id` selects exactly the server's configured
default workspace, never all workspaces. `project_id` names a registered project
inside that workspace. On capture, omitted `visibility` chooses `project` when a
project is present and otherwise the workspace default. On
lookup/search/list/status updates, pass a nested MCP
`scope = {workspace_id, project_id?, visibility?}` argument; omitted visibility
reads the allowed audience union inside that one workspace. Always reuse the
stored workspace/project context when refreshing or mutating an existing
session. See [`docs/spaces.md`](../../docs/spaces.md).

**`[[artifacts]]`** attach references — a PR, a note, a file, a branch — to the
session. Each is a TOML table in an `[[artifacts]]` array: `kind` and `title`
are **required**, `detail` is optional; the server assigns `position` from array
order (don't author it). A session may carry at most 250. Unknown fields, a
single `[artifacts]` table, or a singular `[[artifact]]` block are **rejected
with an error** — so once `session_capture` returns success, the artifacts did
land.

### The resumable handle (`session_id`)

`session_id` is a **best-effort harness conversation id** — the handle that lets
a human re-open the _actual chat transcript_ later. It is **not** the key (the
integer `id` is), it is free-form, and it is **nullable**: a session with no
resumable transcript should carry no handle rather than a dead value.

**Where it comes from is harness-specific.** The rule is the same everywhere:
**only stamp an id confirmed resumable through a verified local transcript or
the harness's supported remote route.** Id sources and verification paths differ
by harness. For an unlisted harness, determine its own id and verification route
rather than assuming another harness's env var or storage layout applies.

> ⚠️ **Absence of one harness's signal is not evidence of "no transcript."** An
> agent that checks only `CLAUDE_CODE_SESSION_ID`, finds it unset, and concludes
> the session is unresumable will silently drop a perfectly good handle when
> running under a different harness. Check the harness you are actually in.

**Claude Code**

- **Id:** exposed in the environment as `CLAUDE_CODE_SESSION_ID`. This is
  harness-specific and may change in future Claude Code versions — treat it as
  advisory, not a contract. If it's unset, don't invent one; leave `session_id`
  out.
- **Transcript:** check by **glob** — `~/.claude/projects/*/<session_id>.jsonl`.
  The id is unique, so this finds the transcript no matter how Claude Code
  encodes the project-dir name (it folds more than just `/` — `_`, `.`, etc. all
  become `-`, so don't try to reconstruct the path by hand). Treat
  `CLAUDE_CODE_CHILD_SESSION=1` as a _caution_ that the id may be a sub-session
  rather than the top-level conversation (the two signals can disagree — a child
  env can still have a real transcript): let the glob decide, and when in doubt
  leave it out.

**GitHub Copilot CLI**

- **Id:** there is **no `CLAUDE_CODE_SESSION_ID`-style env var**. Run `/session`
  in the conversation being captured (rerun it after opening a remote result);
  the id is also displayed on exit and names the local session-state directory.
  It is a UUID.
- **Local transcript:**
  `<copilot-config-dir>/session-state/<session_id>/events.jsonl`. Resolve the
  active config directory in precedence order: `--config-dir=DIRECTORY`
  (deprecated), `$COPILOT_HOME`, then `~/.copilot`. Confirm it exists **and
  holds real turns** before stamping — a session dir can exist with a near-empty
  log. A quick sanity check is that the file contains `assistant.message`
  events, not just `hook.*` / lifecycle noise. If the active config directory is
  non-default, record the resolved transcript path in `resume_context`; there is
  no dedicated schema field for it.
- **Remote availability and data locality:** Copilot syncs sessions to GitHub by
  default, enabling cross-machine resume and storing a copy off the originating
  machine. Users can opt out with `"remoteExport": false`; organization policy
  can disable sync. Check the interactive picker's remote tab (switch with
  `Tab`) rather than assuming locality; if it cannot be checked, report that.

**Codex**

- **Id:** exposed in the environment as `CODEX_SESSION_ID` (a UUID). In the
  Codex TUI/desktop app `CODEX_THREAD_ID` is also set and, as observed with
  Codex 0.180.0, holds the same value — treat `CODEX_SESSION_ID` as the handle
  and `CODEX_THREAD_ID` as a cross-check, not as two ids. Like the other env
  vars here this is advisory, not a contract; if it is unset, don't invent one.
- **Transcript:** Codex records each session as a rollout file under
  `<root>/sessions/<YYYY>/<MM>/<DD>/`, named
  `rollout-<timestamp>-<session_id>.jsonl`, where `<root>` is `$CODEX_HOME` when
  that variable is set and `~/.codex` otherwise — all Codex state, sessions
  included, moves with `CODEX_HOME`, so resolve the root first rather than
  hard-coding `~/.codex`. Check by **glob** —
  `<root>/sessions/*/*/*/*-<session_id>.jsonl` — and confirm it exists **and
  holds real turns** before stamping. When the agent runs inside a sandbox that
  denies reads under that sessions directory (Codex's own restricted profiles
  deny the default location), the file route cannot be checked from inside; use
  the harness route instead: the Codex TUI's `codex_tui` MCP server exposes
  `read_thread(thread_id)`, and a successful read that returns the
  conversation's own turns verifies the handle without filesystem access. Say
  which route verified the handle in `resume_context`.

Before stamping a new or replacement handle, verify either its matching local
file (including substantive turns) or, for a harness with supported sync, that
the remote session resolves in its picker. Record non-default transcript paths
and remote-only verification in `resume_context`; an honest "no transcript"
beats an id that resolves to nothing. This does not retire a previously verified
handle merely because a later refresh cannot see its origin file; use the
refresh rule below.

**Regardless of harness:**

- **Stamp `harness` alongside it, plus known origin metadata.** `machine` and
  `working_dir` record where the conversation originated; never substitute a
  host that merely verified a remote handle. If the origin is unknown, omit
  those fields and record the verification environment in `resume_context`.
  `harness` selects the resume mechanism. For a listed harness, use the resume
  table's exact stored value: `harness = "Claude Code"`,
  `harness = "GitHub Copilot CLI"`, or `harness = "Codex"`. These are
  documentation conventions, not a schema-enforced enum; for an unlisted
  harness, use its stable product name consistently. See _Resuming the actual
  conversation from the CLI_ below for how the fields are used together.
- **Refresh caveat:** on a re-capture (with `id`), the server
  **COALESCE-preserves** `session_id` — omitting it **keeps** the stored handle,
  but does **not** preserve `harness`, `machine`, or `working_dir`; omitted
  ordinary fields become `NULL`. A refresh may omit `session_id` to retain a
  previously verified handle without re-verifying it; preservation is not proof
  of current availability. Even then, re-send its stored resume metadata from
  `session_lookup`, and retain any handle-specific locator or verification note
  in `resume_context` (such as a non-default Copilot transcript path) while
  updating the rest of the work-log. When replacing the handle, replace that
  metadata with values matching the new one. Never attach the current harness to
  a preserved foreign handle. TOML capture cannot reset the handle to SQL
  `NULL`; retire one with `session_id = ""`, which is functionally "no handle".

### Minimal example (verified round-trip)

```toml
+++
title = "Investigate flaky billing integration test"
status = "active"
agent = "claude-opus-4-8 (Claude Code)"
started_at = "2026-06-08"
last_update = "2026-06-08"
repo_url = "https://github.com/acme/billing-service"
branch = "fix/flaky-invoice-test"
goal = "Find and fix the intermittent failure in test_invoice_rounding."
+++
```

### Sensitive personal example

The seeded `sensitive` workspace is personal-only. It requires a verified OAuth
subject or a local shared-key deployment configured with
`MCP_ACCESS_KEY_PRINCIPAL`; project/workspace visibility is rejected:

```toml
+++
title = "Private work log"
status = "active"
workspace_id = "sensitive"
visibility = "personal"
goal = "Keep particularly sensitive work in my personal audience."
+++
```

### Full example (verified round-trip)

```toml
+++
title = "Add Redis-backed rate limiting to the API gateway"
status = "awaiting_review"

# identity
agent = "claude-opus-4-8 (Claude Code)"
agent_version = "1.2.0"
harness = "Claude Code"

# where
machine = "workstation-01"
working_dir = "/home/dev/src/api-gateway"
repo_url = "https://github.com/acme/api-gateway"
branch = "feature/rate-limit"
head = "9f3a1c2b7d4e5f6071829304a5b6c7d8e9f00112"
worktree = "/home/dev/src/api-gateway"

# resumable handle — harness conversation id (machine-local transcript); omit if none
session_id = "9c8b7a6d-5e4f-3210-fedc-ba9876543210"

# when
started_at = "2026-06-07T14:30:00Z"
last_update = "2026-06-08T09:15:00Z"
ended_at = "2026-06-08T09:15:00Z"
session_date = "2026-06-08"

# what
goal = "Add per-client rate limiting at the gateway, backed by Redis, behind a feature flag."
tags = ["api-gateway", "rate-limiting", "redis"]
linked_issues = ["ACME-1487", "ACME-1490"]
# free-form, unvalidated — reference other sessions by their integer id
related_sessions = ["42", "57"]

summary = """
Implemented a sliding-window limiter in middleware/ratelimit.go, wired it into the
gateway chain behind the rate_limit_enabled flag, and added unit + integration tests.
Redis client is reused from the existing pool. PR #214 is open and green in CI.
"""

resume_context = """
The limiter is feature-flagged OFF by default; flip rate_limit_enabled in
config/gateway.yaml to exercise it. Integration test spins up a Redis container via
testcontainers. Open question for review: per-instance counters vs a shared Redis Lua
script for cross-instance accuracy — see next_actions.
"""

next_actions = [
  "Address review feedback on PR #214",
  "Decide per-instance counters vs shared Redis Lua script for cross-instance accuracy",
  "Document the new config keys in the gateway README",
]

blockers = [
  "Waiting on platform-team review for the Redis Lua-script question",
]

# artifacts — kind + title required, detail optional; the server assigns `position`
[[artifacts]]
kind = "pr"
title = "api-gateway#214"
detail = "Open PR implementing the sliding-window limiter."

[[artifacts]]
kind = "note"
title = "Benchmark: sliding-window vs token-bucket"
+++
```

## Capturing a session

Apply the [save cadence](#save-cadence) before assembling a payload. Every save
— scheduled, explicit, final, or retried — includes all pending substantive
changes, not just the latest turn. Follow the full replacement contract below to
retain existing fields and artifacts.

1. Populate `repo_url`, `branch`, and `head` from the **live checkout**
   (`git rev-parse`, `git branch --show-current`), not memory or returned
   `raw_toml`. For a new record or replacement handle, take `harness`,
   `session_id`, and any known origin `machine` / `working_dir` from the owning
   transcript; never invent a remote origin. When retaining a stored handle,
   re-send its stored resume metadata instead of substituting the current
   harness.

   A recapture (`id` present) is a full replacement of the authorable document
   and artifact set, not a patch. `title` remains required. Apart from
   `session_id` and `status`, which are preserved when omitted, omitted optional
   scalars become null, omitted arrays become empty, and omitting all
   `[[artifacts]]` blocks deletes stored artifacts. Re-send every field and
   artifact you intend to retain, taking stored values from `session_lookup`'s
   structured record and updating them from live context where applicable.
   Re-send the stored `workspace_id`, `project_id`, and `visibility` so the
   existing row is targeted through its actual audience. **Omit `status` unless
   you are deliberately changing lifecycle state.**
2. Assemble the TOML in memory (no on-disk file needed).
3. Call `session_capture(toml_text)`. It returns
   `{id, session_id, status, created,
   reembedded, workspace_id, project_id, visibility}`.
4. **First capture only:** the front matter has no `id`, so the server **mints
   one** and returns it (`created: true`). **Retain that `id` for this
   work-thread** — stash it in agent project memory, or plan to re-discover it
   via `session_lookup(branch="…")` / `session_search` — and **include it on
   every later capture.** The `id` makes the call _update_ the same record
   (`created: false`); re-embedding happens only if
   `title`/`goal`/`summary`/`resume_context` or the model contract changed.
   Supported long fields are fully indexed without shortening them. A failed
   chunk changes neither the canonical record nor its artifacts/index.
   Context-overflow queries must be shortened; a transport timeout still
   requires reconciliation. [Embedding limits](../../docs/embedding-limits.md)
   define byte, chunk and deadline bounds.

   > ⚠️ **Omitting `id` on a re-capture creates a duplicate session, not an
   > update.** The "never author `id`" rule means _never invent one_ — only ever
   > re-send the exact value the server handed you. (`session_id` is a separate,
   > optional resumable handle — not the upsert key; omitting it never
   > duplicates.)

   > ⚠️ **A record whose `id` you've lost or never received** — including an
   > initial capture whose response was lost — takes the insert path on a
   > straight re-capture and can mint a _duplicate_, orphaning the existing DB
   > row. First recover the matching row's `id` and current state
   > (`session_lookup(branch="…")` or `session_search`, in the original scope).
   > Apply the reconciliation rules above: skip an already-satisfied retry and
   > include the recovered `id` on any necessary recapture.

5. Don't author provenance — the server stamps `source` / `source_node`.

## Resuming a session

- On a resume cue, locate the session first, supplying its workspace/project
  scope when it is not in the configured default:
  - by branch → `session_lookup(branch="<branch>", scope={…})` (on a branch tie,
    effective freshness wins: caller-supplied `last_update` when present,
    otherwise server-managed `updated_at`; remaining ties use `updated_at` then
    `id`);
  - by id → `session_lookup(id=<id>, scope={…})`;
  - fuzzy ("the session where I chased the flaky invoice test") →
    `session_search(query=…, scope={…})`, then `session_lookup` the best hit.
- `session_lookup` _fetches_ the stored record; it does not resume execution.
- Read current state from the structured fields. The returned `raw_toml` is only
  the verbatim input of the last capture, may lag later lifecycle updates, and
  is not a safe recapture template.
- **Read `resume_context` + `next_actions` + `blockers` before acting.**
  Reconstruct the working state from `repo_url` / `branch` / `head` rather than
  guessing.

### Resuming the actual conversation from the CLI

`session_lookup` restores the _work-log_, not the chat. To get the original
**transcript** back you run the harness's own resume command yourself — there is
no resume wrapper, and the two ids are **different namespaces**:

> ⚠️ **Resuming with the OB `id` does NOT work.** The OB integer `id` is the
> record key; a harness resume command wants the _harness conversation id_,
> which is stored in the record's `session_id` field. Passing the OB `id` (or a
> session's title) just errors — e.g. Claude Code reports "No conversation
> found".

Manual resume, search-driven:

1. **Find it:** `session_search(query=…)` to discover, then
   `session_lookup(id=…)` for the full record — or `session_lookup(id=…)` /
   `session_lookup(branch=…)` directly if you already know it.
2. **Read the resume fields:** `harness`, `session_id`, plus `machine` and
   `working_dir` when known. The latter are origin metadata and may be unset for
   a verified remote handle; don't invent them. For a legacy row with no
   `harness`, use `agent` as a hint, probe known local transcript paths and any
   supported remote picker, and infer a harness only when the handle resolves.
3. **Resume with the matching harness:**

   | Stored `harness` value | Resume with                                                                  | Availability check                                                                          |
   | ---------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
   | `"Claude Code"`        | `claude --resume <session_id>`                                               | Recorded machine; confirm the local transcript glob                                         |
   | `"GitHub Copilot CLI"` | `copilot --resume <session_id>`; `/resume <session_id>` inside an active CLI | Check both local and remote tabs in the session picker                                      |
   | `"Codex"`              | `codex resume <session_id>`                                                  | Recorded machine; confirm the local transcript glob, or `read_thread` via the Codex TUI MCP |

   On the origin machine, start from `working_dir`. Elsewhere, use the
   equivalent checkout identified by `repo_url`, `branch`, and `head`; the
   recorded path may not exist. `machine` records the origin and is an access
   requirement for local-only transcripts, not for a Copilot session confirmed
   remotely.

> This is why `harness` is worth stamping on every capture: without it, a
> resuming agent has to guess which command applies, and guessing wrong reads as
> "not resumable."

**No transcript available** means `session_id` is unset or empty, or **every
applicable resolution route has failed**: the current machine, the harness's
supported remote listing, and the recorded origin machine when reachable. If a
route could not be checked, report only the narrower failure (for example,
"absent locally and remotely; origin not checked"), not a categorical "no
scrollback." Once every applicable route has failed, start a fresh session in
the relevant harness and rebuild from the work-log (`resume_context` +
`next_actions` + `blockers`), checking out `repo_url` / `branch` / `head`. Say
plainly that scrollback wasn't available and context came from the session
record.

## Searching & listing

- "What's awaiting review / blocked / active" →
  `session_list(status=…, scope={…})` (pure SQL filter; also filters by
  `repo_url`, `branch`, `agent`, `tag`, `linked_issue`, `since`, `until`).
- Fuzzy recall over title/goal/summary/resume_context →
  `session_search(query, …)` (semantic; optional `status` / `repo_url` / `tag`
  pre-filters and `threshold` minimum cosine similarity, default `0.5`).

## Lifecycle

The same [save cadence](#save-cadence) governs lifecycle writes. A transition
that ends work, pauses for review, or stops on a blocker is a
final-significant-turn trigger and saves immediately. A mid-work status change
waits for the next otherwise-applicable checkpoint.

Use `session_update_status` only when status is the sole pending change. If any
context or artifact changes are also pending, use one `session_capture` that
includes them and the new status. Do not issue both for the same checkpoint.

- Quick transitions (e.g. mark `done` after a PR merges, or `blocked` when
  stuck) → `session_update_status(id, status, scope={…})`. Usable from any
  surface with no checkout; it writes the new structured `status` straight to
  the canonical store and returns `{id, status}`. It intentionally does not
  rewrite historical `raw_toml`. The write advances server-managed `updated_at`,
  so it also advances effective freshness when caller-supplied `last_update` is
  absent; a branch lookup may then select that session as the newest match.
  There is no file to reconcile.

## Honesty guardrails

These directly counter the "agent asserts success about its own state" failure
pattern.

- **Never claim a session was captured/updated unless the tool returned
  success.** Surface the actual return (`created`, `reembedded`, `status`).
  After an unknown write outcome, report the current state verified by a
  successful lookup; do not invent the missing write-result fields.
- If a write fails or provenance can't be stamped, **say so plainly** — don't
  paper over it.
- **Don't fabricate** `id`s, statuses, or artifact refs — report only what the
  tools return (don't claim an artifact landed unless the capture succeeded).
- **Don't claim a conversation is resumable** unless `session_id` is non-empty
  and the matching harness resolves a verified local transcript or supported
  remote session. Report what's actually known — origin host, directory, and
  `session_id` (or "no resumable transcript recorded") — and let the human
  resume.

## Anti-patterns

- Don't shove session data into `thoughts` (or free-form memories into
  sessions).
- Don't mutate sessions with raw SQL against the `sessions` schema — go through
  `session_capture` / `session_update_status`.
- Don't recapture a session's returned `raw_toml`; it is historical input and
  may differ from current structured state. Build a fresh document, include the
  server-issued `id`, re-send every field and artifact you intend to retain, and
  omit `status` unless intentionally changing it.
- Don't omit `id` when re-capturing (you'll mint a duplicate).
- Don't stamp `session_id` unchecked — verify a substantive local transcript
  (Claude Code: glob `~/.claude/projects/*/<session_id>.jsonl`; GitHub Copilot
  CLI: check `<copilot-config-dir>/session-state/<session_id>/events.jsonl`) or
  a harness-supported remote session. Leave an unresolved id unset rather than
  guess.
- Don't treat one harness's missing env var as proof there's no transcript —
  `CLAUDE_CODE_SESSION_ID` is unset under GitHub Copilot CLI, which has its own
  id and transcript. Check the harness you're actually running in before
  recording "no resumable transcript".
- Don't author nested `[identity]` / `[where]` / `[state_for_resuming]` blocks —
  the schema is flat.
- Don't omit a non-default session's scope on lookup, refresh, or status update;
  omission selects the configured default workspace and therefore cannot target
  that row.
- Don't author server-stamped fields (`source`, `content_hash`, …).
- Don't pin embedding-model or dimension assumptions in session tooling —
  sessions follow whatever the Open Brain deployment uses.
