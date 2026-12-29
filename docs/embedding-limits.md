# Embedding coverage, limits, and index migration

Server 1.28 indexes full supported thoughts and session embedding fields as
passages. Each thought/session remains **one canonical record**, with its
original ID, full content or TOML, and artifacts. Chunks are dependent index
data; lookup and search never return separate passage records.

## Source and retrieval contract

Thoughts embed their complete stored content. Fingerprint deduplication still
retains the original canonical text, including its original case/whitespace;
recapture embeds that retained text. Content updates embed the full replacement.
Session source is `title`, `goal`, `summary`, `resume_context`, in that order,
joined by three NUL delimiters. Arrays, artifacts, repository, branch and other
fields remain stored and **are not embedded**. SHA-256 covers the entire
selected source, including text beyond the old 8000 UTF-16-unit prefix.

Version `passages-v1-no-prefix` uses unmodified text and no task prefixes. The
model's special tokens count against its context automatically: every request
uses `truncate:false`. The first split targets 4096 UTF-16 units at grapheme
boundaries. This is a request-size heuristic, **not a token guarantee**. Only
HTTP 400 with the exact Ollama context-overflow error causes recursive
splitting. No other error is retried. A single grapheme longer than the initial
target is tested intact against the model. A grapheme that cannot fit is
rejected; surrogate pairs, combining sequences and emoji clusters are never
split.

The index stores separate passage vectors in one vector-array row per parent.
Search scores a record by its **maximum passage cosine similarity**, then ranks
distinct canonical IDs. This preserves late-passage matches without multiplying
results. Pooling was rejected for this contract: for orthogonal synthetic
passages, one distinctive passage among many unrelated passages has best-passage
cosine 1, while their average approaches the unrelated direction. This explains
the choice; it is not a model-quality measurement. Maximum similarity can favor
longer documents with more chances to match, which requires corpus evaluation.

Initial passage retrieval uses exact distance scoring, with a transaction-local
5-second SQL statement timeout. It scans eligible passage vectors and groups
before limiting records; `LIMIT` bounds returned candidates, not database work.
It does not use the legacy HNSW indexes. Thought lexical parsing, negative-term
gates, trigram fallback, provenance filters and RRF remain as described in
[hybrid search](hybrid-search.md). The vector leg ranks canonical records before
fusion. Session filters apply before passage scoring. Search uses a repeatable
read transaction so readiness and retrieval observe one corpus snapshot.

Search queries have one embedding. A query that exceeds the actual model context
is rejected with a validation error asking for a shorter query. Queries are
never truncated, split into an OR, or silently changed before lexical parsing.

## Bounds and reporting

| Stage                               | Bound and outcome                                                                                                                        |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Thought content / full session TOML | 100,000 UTF-8 bytes each; rejected before embedding if oversized                                                                         |
| Session artifacts                   | At most 250 per session; a longer list is rejected before embedding, and the stored record stays unchanged                               |
| Selected embedding source           | 100,000 UTF-8 bytes; malformed Unicode rejected                                                                                          |
| Query text                          | 8192 UTF-8 bytes and one strict model-context fit; byte fit alone does not promise token fit                                             |
| Initial document passage            | Target 4096 UTF-16 units at a grapheme boundary; overflow splits further                                                                 |
| One document index                  | At most 128 successful chunks and 255 embedding attempts                                                                                 |
| Embedding job                       | 15 seconds total for source embedding plus runtime/model checks; each HTTP request also respects `FETCH_TIMEOUT_MS` (default 15 seconds) |
| Concurrency                         | Two embedding jobs and at most two embedding HTTP requests per process; overload rejects without an unbounded queue                      |
| Upstream response                   | 64 KiB embedding JSON; 8 KiB error body; 256 KiB identity response                                                                       |
| SQL search                          | 5 seconds per statement; exact scan costs grow with visible passage count                                                                |
| Authenticated HTTP body             | 1 MiB for REST/MCP; source-field limits apply inside that envelope                                                                       |
| MCP batch                           | At most 20 JSON-RPC messages in one request; a longer batch is refused with `400`                                                        |
| MCP result                          | 120,000 serialized UTF-8 bytes, including JSON escaping; oversized results report omissions and recovery guidance                        |

Canonical records remain complete even when the MCP serialization budget
requires field omission; use the reported REST recovery path to retrieve the
full record.

The 100,000-byte bound is an admission ceiling, not a promise that every input
below it finishes. The model's throughput, token density, cold-load time and
concurrent load determine how much text fits into the 15-second job budget. That
budget is a compile-time constant; raising `FETCH_TIMEOUT_MS` does not raise it.
A slower backend can reject a smaller document on deadline, before any
canonical/index write. Size the maintenance window from representative
measurements rather than the byte ceiling.

A successful embedding covers the complete selected source. Capture and changed
thought updates return `embedding_coverage` (MCP thought capture includes it in
its text result): `complete`, contributing `fields`, `utf8_bytes`,
`utf16_units`, `chunks`, and `contract`. Session refreshes that reuse an
unchanged index omit this optional field and return `reembedded:false`.

Embedding errors identify document/query stage, contributing fields, measured
UTF-8 bytes and UTF-16 units, and `write=not_started` or `search=not_started`.
HTTP status, timeout and context overflow are distinct; upstream error bodies
are never echoed. REST uses 400 for a context-overflow query and 502 for
upstream failure; MCP returns a tool error. A transport timeout after a request
was sent still has an **unknown** write outcome: reconcile by lookup before
retrying.

All required vectors exist before the canonical write begins. Canonical fields,
passage vectors, artifacts, revisions and degradation events commit together. A
failed chunk writes nothing; a failed index write rolls the transaction back.
Unchanged session refreshes recheck their source/contract under the parent lock,
so a concurrent edit cannot pair old vectors with new fields. Source-changing
SQL or an old writer invalidates the dependent index in the same transaction.

The index uses forced parent-gated RLS. A thought move changes the parent
audience and immediately changes vector visibility; owner deletion cascades. No
copied workspace/owner fields can drift from the canonical row.

## Runtime identity and the known tokenizer defect

The embedding contract hashes strategy version, model name, model manifest
digest and dimensions. Both document and query paths verify that identity
before/after work. Sessions reuse an index only when its full-source hash and
contract both match. Rebuild the whole corpus for a model/prefix/strategy
change; a mutable model tag is insufficient.

Since server 1.29 the contract **does not include the Ollama runtime version**.
Releases rarely change a pinned model's vectors, and some installations cannot
pin the runtime: a native desktop install may be upgraded by device management
at any moment, even between the start and end of one request. Treating every
release as incompatible made such an installation reject every capture and
search until an operator re-embedded the corpus. The server now distinguishes a
proven break from a version change:

- **Proven corruption fails closed.** The server remembers the runtime version
  whose canaries last passed. Any identity check that observes a different
  version reruns them before that runtime's vectors are used: at startup, before
  and after every document or query embedding, and for every backfill record.
  The version is read again afterwards, and a runtime swapped in mid-check is
  not cached as validated. Every model gets the distinct-input collision canary.
  For `nomic-embed-text`, an uncased WordPiece model, a correct runtime also
  lowercases and strips accents, so an upper/lowercase pair and an
  accented/plain pair must each reach cosine 0.999 (the validated 0.34.1 and
  0.35.0 measure exactly 1). A failure rejects the request with
  `write=not_started` or `search=not_started`. The canaries rerun only when the
  reported version changes, so a custom runtime build must report a distinct
  version string.
- **Subtler drift is monitored, not gated.** A release could move vectors
  without tripping the canary, for example through a different numeric backend.
  Until that is noticed, new vectors mix with old ones and ranking degrades;
  nothing fails. Every accepted change is logged as
  `[embedding] runtime version changed A -> B; runtime canaries passed`. Compare
  a sample of stored records with the current runtime, rebuilding each and
  comparing every passage as the relabel below does, and recover with a
  [rebuild](#recovering-from-runtime-drift). The
  [early warning](#early-warning-for-new-ollama-releases) tests the latest
  stable release daily, before deployments adopt it.

A distinct-input canary rejects the uppercase collision reproduced in the
[September investigation](investigations/2026-09-16-embedding-context-overflow.md).
This detects that particular corruption; it does not certify arbitrary tokenizer
behavior. Before deliberately adopting a runtime, still separately validate the
selected runtime/model with casing, unknown-token, multilingual, boundary and
representative retrieval probes. Nomic's
[model card](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5#usage)
recommends task prefixes; introducing them is a separate, versioned contract
change requiring retrieval evaluation and another rebuild.

The tested Ollama 0.24.0 runtime still fails the canary. Read-only tests of
strict chunk **fit** succeeded for prose, code/UUIDs, CJK, combining characters,
emoji, and the measured boundary; see
[recorded results](investigations/2026-09-16-chunk-fit.jsonl). Those results do
not validate search quality or make that defective runtime deployable. The
original historically rejected session payload was not recovered; synthetic
fixtures do not claim byte-for-byte incident replay.

### Current baseline: Ollama 0.35.0

Ollama **0.35.0** is the verified baseline. Both Compose stacks pin the
multi-platform image index
`sha256:2a6e883b917fc543389599dae79918f5cac9e1438890506982f44aa4f5625d01`, and
the [early-warning workflow](#early-warning-for-new-ollama-releases) judges
every later release against this pin.

The workflow's A/B test against 0.34.1
([run 36759535165](https://github.com/lcjanke2020/ob1-selfhosted/actions/runs/36759535165))
reported `compatible` with the same Nomic model manifest (`0a109f422b47…`). All
48 passages of the 35 fingerprint items were **bitwise identical** to the 0.34.1
vectors, with equal chunk counts. The runtime probe passed with the same results
as 0.34.1: casing and accent pairs at cosine 1, unrelated uppercase phrases at
about 0.252, 2046 repetitions fitting the 2048-token context while 2047 were
rejected, and all three retrieval checks ranking the intended document first. As
with 0.34.1, only CPU inference of the Linux amd64 image was measured.

Because the vectors are identical, upgrading a 1.29+ deployment from 0.34.1
needs no relabel or re-embed. Pull the new image and restart only Ollama; the
server reruns its runtime canaries when it sees the new version. Rolling back is
the same operation with the previous pin.

### Previous baseline: Ollama 0.34.1

Ollama **0.34.1** passed an isolated CPU test on Linux amd64 with the **same
Nomic model manifest** as the deployment, and was the Compose pin until 0.35.0.
Its multi-platform image index is
`sha256:0c0a83210471fb50226bcdc2d6611d20ab13ae87e024cc304c94a6a5765c5e65`. The
tested amd64 manifest is
`sha256:8eb6c4d16138c8320f2598f03e01b3549f6ed2e41fe6ac16329a5a921b314914`; arm64
was not tested.

The actual app runtime gate passed. Upper/lowercase versions of the same phrase
had cosine 1; unrelated uppercase phrases were distinct (cosine about 0.252).
The accent-normalization pair also matched. The effective context remained 2048
tokens: 2046 repetitions plus special tokens fitted, while 2047 were rejected in
strict mode. All seven chunk-fit cases completed inside the 15-second budget in
this fixture. Three synthetic retrieval checks ranked the intended document
first using its final passage. These are bounded smoke tests, not a multilingual
or corpus-wide quality certification, nor a latency guarantee on another host.

See the
[recorded results](investigations/2026-09-16-ollama-0341-validation.jsonl) and
[reusable probe](../scripts/probe-embedding-runtime.ts). The upstream
[uppercase issue](https://github.com/ollama/ollama/issues/13942#issuecomment-4617769764)
already reported corrected behavior in 0.30.0/0.30.3. The still-open truncation
PR is not a prerequisite for our strict chunking path. Before cutover, repeat
the checks on the target CPU and evaluate representative approved records.
Vectors written by a canary-failing runtime such as 0.24.0 are not compatible
with a corrected one: replacing it needs the full rebuild below, not a relabel.

## Early warning for new Ollama releases

The
[Ollama early-warning workflow](../.github/workflows/ollama-early-warning.yml)
tests the latest stable `ollama/ollama` release once a day, before deployments
upgrade to it. Intermediate releases published between two runs are not tested
separately; a manual run takes any version. The daily gate compares the latest
release with the pinned image. It skips the run when that release is already
pinned (the same version and image digest), or when an evaluation with the same
candidate image digest, pin, model digest and harness revision was already
delivered. The harness revision hashes every file the measurement executes or
configures, including the server's embedder, chunker, runtime canaries and Deno
lockfile. A registry or GitHub failure fails the gate rather than skipping.
Otherwise the [runner](../scripts/ci/README.md#ollama-early-warning-runner)
starts three containers on one GitHub-hosted runner, each from a copy of one
model store verified against the pinned manifest digest:

- **pinned**: runs the [runtime probe](../scripts/probe-embedding-runtime.ts). A
  failure here means the runner cannot judge the candidate.
- **control**: the pinned image again, in a fresh process. Its vectors must
  match the pinned ones. This sets the noise floor and catches harness faults.
- **candidate**: runs the same probe.

A fingerprint of fixed synthetic canaries then goes through the server's own
embedder and chunker on each endpoint:
[`scripts/embedding-fingerprint.ts`](../scripts/embedding-fingerprint.ts) covers
casing, accents, code, identifiers, several scripts, emoji, NUL-joined session
text, and multi-passage documents up to the context boundary. The verdict
compares every passage of the candidate with the pinned one:

| Verdict      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compatible` | The probe passes, chunk counts are equal and every passage reaches cosine 0.999 (the relabel guard's bar). The summary says whether the vectors are bitwise identical.                                                                                                                                                                                                                                                 |
| `drift`      | The probe passes, but some passage falls below 0.999 or a chunk count differs. Deployments on that version mix incompatible vectors silently.                                                                                                                                                                                                                                                                          |
| `broken`     | The probe or an embedding fails, or the candidate reports a different digest for the same model files. When the failure comes from code the server shares (identity reads, embedding requests, runtime canaries, contract), a 1.29+ server on that version fails closed. When only the probe's own assertions fail (casing, strict context boundary, late-passage retrieval), the server keeps writing, as with drift. |
| `error`      | The harness could not judge. The run fails, and the next scheduled run retries.                                                                                                                                                                                                                                                                                                                                        |

The job summary and a JSON artifact kept for 90 days record every verdict.
Scheduled and manual runs on `main` then notify:

- **Drift or broken** keeps one issue per candidate version, labelled
  `ollama-early-warning`. The first evaluation opens it; a later evaluation of
  the same version comments on it, updates its title and reopens it if needed.
  Watching the repository delivers it as a GitHub notification, including email
  to the watching account's notification address.
- **Every delivered evaluation** sends a Pushover alert; **compatible** sends a
  low-priority "safe to bump" notice instead, and closes an open issue for that
  version with a comment.
- **A failed run** (an `error` verdict, a gate failure or a failed delivery)
  sends a low-priority Pushover notice linking the run.

Each issue body and comment also carries the evaluation key, and only text
written by the workflow's own identity counts, so a comment from another account
cannot mark an evaluation as already reported. The deduplication record is a
small delivery marker that the notify job uploads only after all of these
succeeded. A failed delivery therefore leaves no marker, and the next scheduled
run measures and delivers again. The gate counts a marker only from a scheduled
or manual run of this workflow on `main` in this repository, never from a pull
request.

Pushover needs the repository secrets `PUSHOVER_APP_TOKEN` and
`PUSHOVER_USER_KEY`; without them the workflow logs a warning and sends nothing,
but the evaluation still counts as delivered. After adding them, run the
workflow manually with `force` to send the notice for an evaluation delivered
before they existed. A dedicated Pushover application keeps this token separate
from the server's metadata alerts. Manual runs take any version, including a
release candidate, and can force a re-evaluation. Pull requests that change the
harness run the gate and verdict tests and the same A/B without notifications,
plus a negative control: 0.24.0 must be reported `broken`, with its vectors
measurably moved against a clean control.

The pinned image is the baseline: every candidate is compared with it, never
with an earlier pin. To bump the pin, confirm that the workflow reported the
target version `compatible`, then update both Compose files and
`KNOWN_NON_DENO_IMAGES` in `server/scripts/check_allow_env.ts` to that exact
image index digest, and record the new baseline under
[Runtime identity](#runtime-identity-and-the-known-tokenizer-defect). The next
scheduled run then skips the new pin as already pinned, and later releases are
judged against it. The verdict is a proxy with limits:

- It measures CPU inference of the Linux amd64 image. Pinned and candidate share
  one runner, so CPU backend selection cancels out, but other platforms can
  differ numerically: macOS with Metal, GPUs, or the native installers.
- It catches tokenizer, context-accounting and logic regressions shared across
  platforms, not every platform's numerics.
- Deployments that are already running keep needing their own drift check.

### Upstream model manifest

The same workflow also watches the model. Every run, the model gate fetches the
manifest that the Ollama registry serves for the pinned tag in
[`scripts/nomic_pin.ts`](../scripts/nomic_pin.ts) and compares its sha256, the
digest Ollama reports for a pulled model, with the pinned manifest digest. It
rejects a response that is not a model manifest and downloads no model. A
registry `ollama-content-digest` header that disagrees fails the run, and a
moved tag is reported only when that header is present and matches: the pinned
bytes prove themselves, but an alert telling operators to protect their model
stores needs the registry's corroboration. A registry failure fails the run, as
with the release gate.

Re-publishing the tag is a break for deployments, whatever it does to the
vectors. The embedding contract hashes the manifest digest, and a relabel cannot
adopt a manifest change, so a 1.29+ deployment that pulls the model again (as
the install guides say) rejects every capture and search until a full rebuild.
The registry does not serve an earlier manifest by digest, so after a move the
existing model stores are the only copies of the pinned model. The current pin
was pushed on 2024-02-21.

When the tag moved, scheduled and manual runs on `main` keep one issue per
upstream manifest, labelled `ollama-early-warning`, send Pushover, then upload a
delivery marker. The delivery key names the upstream manifest and the pin, and
the issue carries it as the release lane's issues carry theirs: a key already on
the issue writes nothing (an issue closed after that delivery stays closed),
while the same upstream manifest seen against another pin retitles the issue,
reopens it and comments. The model gate dedupes on the marker exactly as the
release gate does, and the marker is kept for 90 days. While the tag stays
moved, Pushover therefore repeats about every 90 days as a reminder, and a
manual run with `force` sends it again at once; both point at the same issue.
Close the issue after the pin is updated with a full rebuild or the registry
serves the pinned manifest again. Measuring how far the new manifest moves the
vectors is left to that deliberate migration.

GitHub disables scheduled workflows in a public repository after 60 days without
repository activity; re-enable the workflow from the Actions tab.

## Reviewed offline migration and cutover

This change does not automatically migrate, backfill or deploy an existing
installation. Fresh databases also need an activated generation, even when
empty. Operator approval of the migration and rollout is separate from code
review.

1. Back up the corpus and preserve the old app/runtime images. Stop all writers
   and search consumers for maintenance. Validate the chosen corrected runtime
   and keep its model manifest and version immutable.
2. Apply `db/15-embedding-index.sql` as a PostgreSQL superuser after migrations
   01–14, then run `db/03-grants-assertion.sql`. Existing canonical records and
   legacy vectors are retained; the migration initializes no active generation.
3. Run `server/embedding_backfill.ts` in the new app checkout/image with an
   explicitly selected **PostgreSQL superuser** connection and the validated
   Ollama backend. This tool checks `rolsuper`; database ownership or BYPASSRLS
   alone is not supported. Never inherit the request server's `openbrain_app`
   credentials. Planning is **read-only by default** and reports the contract
   and counts needing rebuild without printing payloads. Use the
   [Compose runner below](#compose-backfill-runner), also for the Qubes app
   service. A direct Deno invocation must supply the same `DB_*` superuser
   connection plus the existing required auth/model/privacy settings from
   `server/config.ts`; the tool shares that configuration but starts no server.

4. Review the plan and runtime evidence, then explicitly run the same command
   with `--apply`. The tool reads one canonical row at a time, computes all its
   vectors, and commits its index under a parent lock with full-source hash
   verification. It never creates replacement canonical records or rewrites
   session artifacts/timestamps. It skips matching source/contract pairs on
   rerun. Legacy session `content_hash` becomes the full-source hash on the next
   ordinary refresh; the new index's `source_hash` is authoritative meanwhile.
5. After every canonical record has an index, the tool locks both canonical
   tables, checks full coverage, and activates the contract atomically. Any
   unsupported input, failed embedding, source race or identity drift prevents
   activation. A partially completed backfill can resume; it is not a usable
   mixed-generation search index. Keep the service offline throughout.
6. Start server 1.28 with the same runtime/model. Startup and every search fail
   closed unless the active contract and the entire corpus agree. Verify a
   long-record capture, late-passage search, scoped lookup and failed refresh
   using approved fixtures before ending maintenance.

Backfill commits per record, not per corpus. If it fails, keep maintenance in
place and resume or restore the pre-migration backup and old images. Do not
declare a generation active manually or fall back to searching a mixture. After
new-version writes, an app-only rollback is insufficient; restore the
coordinated corpus/runtime/app backup or conduct a separately reviewed reverse
rebuild.

### Compose backfill runner

Use this for a **fresh empty database too**: migration 15 creates an inactive
generation and `--apply` activates it only after checking coverage. Starting MCP
before activation fails its startup gate. For an upgrade, keep MCP and all other
corpus writers/search consumers stopped throughout this procedure.

First complete migrations 01–16 and the final grants assertion, start only the
database and validated embedding backend, and build the new `mcp` image. Run the
block below from the deployment's Compose directory. Local Compose uses
`deploy/compose-local`; Pattern B uses `deploy/compose-tailnet` with its
existing `COMPOSE_FILE`/`COMPOSE_PROFILES` settings; Qubes uses
`deploy/qubes/app-qube` and its existing database forwarder. Confirm `DB_HOST`,
`DB_PORT`, `DB_NAME`, `OLLAMA_URL` and model selection target the intended
corpus/runtime.

The example uses the standard corpus superuser `postgres`. If renamed, replace
`DB_USER=postgres` with that superuser's name. Enter its current password (the
corpus `POSTGRES_PASSWORD`, not the app or log-sink password). The temporary
container inherits the app's normal configuration with **only its database
identity overridden**. `--no-deps` prevents it from starting MCP/dependencies,
and `run` does not publish the service's ports. The password leaves the shell
when the subshell exits and is not written into the app's configuration.

```bash
(
set -euo pipefail
read -r -s -p 'Corpus PostgreSQL superuser password: ' DB_PASSWORD
printf '\n'
export DB_PASSWORD
docker compose --env-file .env run --rm --no-deps -T \
  -e DB_USER=postgres -e DB_PASSWORD mcp \
  deno run --cached-only --frozen --allow-env --allow-net embedding_backfill.ts

# Review the plan, backup, validated runtime and stopped-writer state first.
read -r -p 'Apply the reviewed rebuild and activate it? Type rebuild: ' rebuild_review
test "$rebuild_review" = rebuild
docker compose --env-file .env run --rm --no-deps -T \
  -e DB_USER=postgres -e DB_PASSWORD mcp \
  deno run --cached-only --frozen --allow-env --allow-net embedding_backfill.ts --apply
)
```

Require successful exit and the final `activated` record before starting MCP.
Failure leaves the service in maintenance; correct the cause and rerun with the
same immutable runtime/model. Matching records are reused. Then return to the
deployment guide's MCP start and smoke checks. Do not start an old app with the
corrected runtime against its old vectors, or present this offline tool as an
online background migration.

## Upgrading a 1.28 generation to 1.29 (relabel)

Server 1.28 also hashed the runtime version into the contract, so every stored
index row and the activated generation carry a label that 1.29 no longer
computes. An unchanged corpus does not need re-embedding; it needs a one-time,
offline **relabel**. Take the usual backup and keep the old image, stop MCP and
all other corpus writers/search consumers, leave the database and embedding
backend running, and build the 1.29 `mcp` image. Then use the same runner shape
as above with `--relabel auto`:

```bash
(
set -euo pipefail
read -r -s -p 'Corpus PostgreSQL superuser password: ' DB_PASSWORD
printf '\n'
export DB_PASSWORD
docker compose --env-file .env run --rm --no-deps -T \
  -e DB_USER=postgres -e DB_PASSWORD mcp \
  deno run --cached-only --frozen --allow-env --allow-net embedding_backfill.ts --relabel auto

# Review the proven previous runtime and the sampled cosine first.
read -r -p 'Apply the reviewed relabel? Type relabel: ' relabel_review
test "$relabel_review" = relabel
docker compose --env-file .env run --rm --no-deps -T \
  -e DB_USER=postgres -e DB_PASSWORD mcp \
  deno run --cached-only --frozen --allow-env --allow-net embedding_backfill.ts --relabel auto --apply
)
```

The tool proceeds only when all of these hold:

1. **The previous generation is proven.** The activated contract must equal the
   1.28 hash of the current model name, manifest digest, dimensions and strategy
   with some runtime version. Pass that version (for example `--relabel 0.34.1`)
   or `auto`, which searches plausible release strings offline in a few seconds.
   A manifest or strategy change matches nothing.
2. **The corpus is complete.** Every record must be indexed under that
   generation.
3. **A sample still matches.** Up to eight thoughts and eight sessions with at
   most eight passages each are rebuilt with the current runtime. Every sampled
   record must keep its passage count, and every passage must reach cosine 0.999
   against its stored vector. Each nonempty record kind must contribute at least
   one comparison: session text reaches the runtime NUL-joined, so a thought
   sample cannot vouch for sessions. Only an empty corpus relabels with nothing
   to compare. This is a relabel guard, not a quality threshold.
4. **The runtime holds still.** The serving runtime's version and digest are
   read before its canaries, after them, after the sample and immediately before
   the transaction. If they move, the sample measured a runtime other than the
   one being accepted, so the tool refuses and asks for a rerun.

The plan prints `previous_runtime`, `current_runtime`, `from`, `to`, `sampled`
per kind, `passages_compared`, `min_cosine` and any `uncovered` kind, and writes
nothing. `--apply` locks both parent tables and both index tables, rechecks the
generation and coverage, then rewrites every index label and the generation in
one transaction. It ends with a `relabeled` record. Rerunning it reports
`already_current`. Then start the 1.29 server.

If any condition fails, nothing changes. Run the full
[backfill](#compose-backfill-runner) (`--apply` without `--relabel`) instead. It
re-embeds every record under the new contract and activates it. This is the path
for an installation whose runtime has already been upgraded beneath 1.28 when
the sample shows that its vectors moved. When only completeness fails because a
few records changed, running the **1.28** image's backfill first re-embeds just
those records with the same runtime; the relabel can then proceed.

A 1.28 app refuses to start against a relabeled generation. To roll back before
any 1.29 write, with the embedding backend still reporting the plan's
`previous_runtime`, keep writers stopped and reverse the plan's `from`/`to`
values as the corpus superuser:

```sql
\set ON_ERROR_STOP on
\set legacy '<plan from>'
\set current '<plan to>'
BEGIN;
SELECT set_config('relabel.legacy', :'legacy', true),
  set_config('relabel.current', :'current', true);
LOCK TABLE public.thoughts, sessions.session, public.thought_embedding_index,
  sessions.embedding_index IN SHARE MODE;
UPDATE public.thought_embedding_index SET contract = :'legacy' WHERE contract = :'current';
UPDATE sessions.embedding_index SET contract = :'legacy' WHERE contract = :'current';
DO $$
DECLARE
  moved integer;
BEGIN
  UPDATE memory_scope.embedding_generation
    SET contract = current_setting('relabel.legacy')
    WHERE singleton AND contract = current_setting('relabel.current');
  GET DIAGNOSTICS moved = ROW_COUNT;
  IF moved <> 1
    OR NOT memory_scope.embedding_ready(current_setting('relabel.legacy')) THEN
    RAISE EXCEPTION 'reverse relabel refused: generation is not % or the corpus is incomplete under %; nothing committed',
      current_setting('relabel.current'), current_setting('relabel.legacy');
  END IF;
END
$$;
COMMIT;
```

The check runs inside the transaction. If the generation did not move or the
corpus is not complete under the restored label, the block raises. psql then
exits nonzero and nothing is committed; without `ON_ERROR_STOP`, the `COMMIT` of
the aborted transaction still rolls back. The DB-init smoke executes this block
from this file, minus its psql meta-commands and with the variables substituted.

After 1.29 writes, the coordinated backup restore described above remains the
rollback.

## Recovering from runtime drift

Monitoring may show that a runtime change moved vectors, or you may want to
converge after an unmanaged upgrade. In either case, re-embed every record with
the current runtime:

```bash
deno run --cached-only --frozen --allow-env --allow-net embedding_backfill.ts --rebuild
deno run --cached-only --frozen --allow-env --allow-net embedding_backfill.ts --rebuild --apply
```

Run both through the Compose runner above, with the same superuser identity and
review step. The plan counts every record, not only mismatched ones. Records
keep the same contract, so the generation stays active throughout. Still keep
writers stopped: the tool stops at a concurrently edited record, and a rerun of
`--rebuild` starts again from the beginning. When the new release itself is the
problem, rolling the runtime back to the one that built the corpus is the
alternative.
