# Install path 2 — Tailnet, and optionally the public internet

This path takes the [local install](../compose-local/README.md) and puts it on
your tailnet — and, if you want claude.ai / Claude mobile to reach it, on the
public internet behind a hardened edge. It reuses
`../compose-local/docker-compose.yml` as the base; the files in this directory
only _add_ to it.

This directory is the **public Funnel + OAuth edge**. Auth here is **OAuth
(RS256 JWT) only** — both static and native `x-brain-key` verification are
disabled on a publicly-reachable deployment (that door lives only in the
[local install](../compose-local/README.md)). It adds Caddy (single `:9787`
listener that discriminates tailnet vs Funnel traffic — **Pattern Y**), removes
the MCP server's host port so Caddy is the only entry point, validates RS256
JWTs on the public door, enforces an Anthropic egress IP allowlist, and ships
observability (access logs → Postgres, daily rollups). This is what claude.ai
and Claude mobile need, since they reach MCP servers from Anthropic's cloud, not
from your device.

Prerequisite: Tailscale installed on the host, plus the base services from the
[local install](../compose-local/README.md) working. The public steps below
replace that guide's native-token client setup: set the `AUTH0_*` trio, and the
overlay clears `MCP_ACCESS_KEY` and disables native tokens regardless of copied
local values.

Interactive clients and
[headless service accounts](../../docs/service-account-oauth-client.md) use this
same OAuth verifier. Scheduled agents normally connect over the private tailnet
branch; the public Funnel branch remains restricted to Anthropic egress.

> **Just want tailnet reach, no public internet?** You don't need this
> directory. Front the [local install](../compose-local/README.md) (x-brain-key
> auth) with `sudo tailscale serve --bg --https=443 http://127.0.0.1:8787` and
> connect tailnet devices at `https://homebox.tailnet-name.ts.net/mcp` with the
> `x-brain-key` header — only WireGuard-authenticated tailnet peers (gated by
> your ACLs) can reach it. The rest of this guide is the public Funnel + OAuth
> door.

## Funnel + OAuth setup

### What changes

`docker-compose.pattern-b.yml` does three things:

1. **Removes mcp's host port mapping** (`ports: !reset null`) — the raw `:8787`
   becomes unreachable from the host, so a stray
   `tailscale funnel http://127.0.0.1:8787` physically cannot reach mcp past the
   Caddy perimeter (IP allowlist, body cap, logging). The supported Docker
   Compose floor is v2.38.2; `!reset` itself was documented in v2.24.4, but that
   individual feature does not define the full compatibility floor.
2. **Disables the complete `x-brain-key` door** — it blanks `MCP_ACCESS_KEY` and
   pins `ENABLE_NATIVE_TOKENS=false`. The base compose enables native tokens and
   may inherit a static key, so both overrides are required to make OAuth the
   only door even when an operator copies a working local `.env` onto a public
   box.
3. **Starts the `log-ingester` sidecar**, which tails Caddy's JSON access logs
   into Postgres (see Observability below).

The `caddy` service itself lives in the base compose file, gated behind the
`pattern-b` profile, with its build context and Caddyfile in this directory.

### OAuth provider setup (Auth0 shown; any RS256 issuer works)

All three of `AUTH0_ISSUER`, `AUTH0_JWKS_URI`, `AUTH0_AUDIENCE` must be set —
the Pattern B override rejects a missing or blank value during Compose
rendering, before any server restart loop. The dashboard steps live in
`../compose-local/.env.example` next to the variables. The one irreversible
decision:

> `AUTH0_AUDIENCE` MUST equal your API Identifier byte-for-byte AND your public
> Funnel URL — `https://homebox.tailnet-name.ts.net/mcp`, no port. The
> Identifier is immutable once the API is created; getting it wrong means
> deleting and recreating the API.

The variable names are retained for compatibility, but any issuer that produces
the documented RS256 JWT profile can be used. Auth0 M2M, Okta API Services, the
generic subject mapping, and a browserless verification command are covered in
[OAuth service accounts](../../docs/service-account-oauth-client.md).

> **Decide tenant membership control before the Funnel goes public.** Whoever
> can become a user of your tenant can request tokens for this API through any
> application that enables their connection and is authorized for it (allow-all
> is the documented default policy for a new API's user flows). For every login
> connection you enable: a Database connection needs **"Disable Sign Ups"**
> turned on (it ships off — sign-ups allowed); a Social connection has **no
> sign-up toggle at all** — everyone with that IdP's account already holds a
> credential your tenant will accept, so leave it disabled unless an Action
> deliberately restricts who may log in. The full trap catalog, the five-check
> audit, and the outcome-evidence Management API commands are in
> [Auth0 setup dangers](../../docs/auth0-setup-dangers.md).

> **Enroll every intended OAuth subject in `oauth_auth.allowed_subject`.**
> Verification proves a token came from your tenant; `subject-admin allow`
> records which exact `sub` values the operator admits. An empty or entirely
> revoked table rejects every Bearer and produces a boot warning. Machine
> subjects also need active rows; `kind=service` classifies an admitted subject.
> Existing deployments must import and verify their legacy lists before starting
> the new server; setting those env variables alone grants no access. Follow
> [OAuth subject admission](../../docs/oauth-subjects.md).

### Start the stack

Copy your filled-in `.env` into this directory (including the required
`METADATA_FALLBACK_POLICY`; Pattern B also needs the `AUTH0_*` trio,
`OPENBRAIN_INGESTER_PASSWORD`, `LOG_SINK_SUPERUSER_PASSWORD`,
`OPENBRAIN_LOGS_ROLLUP_PASSWORD`, `OPENBRAIN_AUTH_ROLLUP_PASSWORD`, and an
absolute `LOG_SINK_SOCKET_DIR`; set `OPENBRAIN_LOGS_BACKUP_PASSWORD` only when
installing an aggregate backup) and uncomment `COMPOSE_FILE` +
`COMPOSE_PROFILES` at its bottom. Then either run with explicit flags:

```bash
cd deploy/compose-tailnet
docker compose --env-file .env \
               --project-directory . \
               -f ../compose-local/docker-compose.yml \
               -f docker-compose.pattern-b.yml \
               --profile pattern-b up -d --wait postgres ollama
```

…or let those two `.env` settings select the files and profile:

```bash
docker compose --env-file .env up -d --wait postgres ollama
```

These commands initialize only the database and embedding backend. Before
starting MCP, pull the configured model (the default is `nomic-embed-text`) and
build the new image:

```bash
docker compose --env-file .env exec ollama ollama pull nomic-embed-text
docker compose --env-file .env build mcp
```

Validate the runtime/model and complete the
[superuser backfill plan and activation](../../docs/embedding-limits.md#compose-backfill-runner),
including `--apply` on a fresh empty database. An external backend needs the
equivalent model preparation there. Only after the command succeeds and prints
`activated`, start the remaining services:

```bash
docker compose --env-file .env up -d
```

The two supported forms agree on file paths (resolved per-file), project
identity (pinned by `COMPOSE_PROJECT_NAME`), and interpolation source (the
explicit `.env`) — so later `exec`/`logs`/`ps`/`down` commands resolve the
running stack whichever form started it.

**The `--env-file .env` flag is load-bearing whenever Compose renders the model
(including `config`, `up`, and `build`). Do not shorten form 2 to a bare
`docker compose up -d`.** Without an explicit env file, `COMPOSE_FILE` makes
Compose resolve its _project directory_ to `deploy/compose-local` (the first
file's directory), then load that directory's `.env` as a second,
lower-precedence source. Any key absent from this directory can then silently
inherit the local install's value — including a future `:?`-guarded setting an
older tailnet `.env` does not know about. Naming the env file explicitly
suppresses that fallback: an absent or empty required value stays absent or
empty and fails closed. Running-project commands such as `exec`, `ps`, `logs`,
and `restart` do not interpolate service variables; they keep the flag as a
uniform convention, while this directory's `.env` supplies `COMPOSE_FILE` and
`COMPOSE_PROJECT_NAME` so they find the same stack.

A `.env` that predates the `COMPOSE_PROJECT_NAME` pin doesn't get the
project-identity guarantee: form 1 falls back to `compose-tailnet`, while form 2
falls back to `compose-local`. See §"Upgrading an existing deployment" before
crossing forms.

### Wire Tailscale

A single Funnel rule on `:443` fronts _both_ tailnet and public traffic (
`tailscale serve` and `tailscale funnel` can't both bind `:443` for one
hostname, and Anthropic's MCP client refuses non-default-HTTPS ports — Pattern
Y's single listener is what reconciles those constraints):

```bash
# Vacate :443 if tailscale serve was bound there (e.g. tailnet-only use):
sudo tailscale serve --https=443 off

# Single Funnel rule. Caddy discriminates tailnet vs public via the
# Tailscale-Funnel-Request header that Tailscale injects only on
# funnel-originated traffic.
sudo tailscale funnel --bg --https=443 http://127.0.0.1:9787
```

Funnel must also be enabled per-device in your Tailscale admin console (Access
Controls → the `funnel` node attribute). Verify with `tailscale funnel status`.

> **Funnel access is locked to an Anthropic egress range.** The active allowlist
> is `160.79.104.0/21`. Ordinary off-list requests to `/mcp` get an empty `403`
> before reaching the MCP server. Caddy checks `client_ip` against the origin
> resolved from `X-Forwarded-For` via the trusted proxy. Review changes to
> [Anthropic's outbound addresses](https://platform.claude.com/docs/en/api/ip-addresses)
> in both complementary matchers and the CI guard together. After changing the
> Caddyfile, [recreate the proxy](#upgrade-caddy) to reload the file.

### Verify the OAuth door + allowlist

Use a tailnet client or an admitted Funnel source for the following probes. From
an off-list public connection, check for an empty `403` on `/mcp`.

```bash
# OAuth discovery metadata (public by design, RFC 9728):
curl https://homebox.tailnet-name.ts.net/.well-known/oauth-protected-resource/mcp

# Funnel door without a token — 401 with a WWW-Authenticate header:
curl -i https://homebox.tailnet-name.ts.net/mcp

# A stale x-brain-key is NOT accepted here (OAuth-only) — also 401:
curl -i https://homebox.tailnet-name.ts.net/mcp -H "x-brain-key: anything"
```

### Connect claude.ai / Claude mobile

claude.ai → Settings → Connectors → Add custom connector → URL
`https://homebox.tailnet-name.ts.net/mcp` (no port) → Advanced: paste your OAuth
application's client_id + client_secret → Connect → provider login + consent.
Captures land with `metadata.door = 'funnel'` and
`metadata.sub = <your OAuth sub>`.

If the connector fails after a successful consent screen, the most common cause
is a client_secret paste mismatch — see the failure-mode catalog in
[`docs/funnel-mcp-perimeter.md`](../../docs/funnel-mcp-perimeter.md).

> **Connecting a local Codex CLI instead?** That's a different client shape — a
> public PKCE client with no secret, authorized per Codex account, per machine.
> See [`docs/codex-oauth-client.md`](../../docs/codex-oauth-client.md).
>
> **Connecting a local Kimi Code CLI?** Same public-PKCE shape for interactive
> login, registered through a time-boxed Dynamic Client Registration window
> (Kimi Code has no pre-registered-client option). For automation or multi-host
> use, prefer the unattended service-account route below instead. See
> [`docs/kimi-code-oauth-client.md`](../../docs/kimi-code-oauth-client.md).
>
> **Connecting a local Google Antigravity CLI (`agy`)?** Same pre-registered
> public-PKCE Native client shape as Codex (no client secret, no DCR window),
> using Antigravity's fixed `https://antigravity.google/oauth-callback`
> paste-code redirect URI. See
> [`docs/antigravity-oauth-client.md`](../../docs/antigravity-oauth-client.md).
>
> **Connecting a local Grok CLI?** Same pre-registered public-PKCE Native client
> shape as Codex (no client secret, no DCR window), with a fixed loopback
> callback `http://127.0.0.1:<port>/callback` and `openid` + `offline_access` so
> Auth0 can issue a refresh token. See
> [`docs/grok-oauth-client.md`](../../docs/grok-oauth-client.md).

### Connect an unattended agent

Create a dedicated provider application using the OAuth `client_credentials`
grant, keep its secret in the agent's secret store, and connect over the
tailnet. Follow the complete
[service-account runbook](../../docs/service-account-oauth-client.md), including
the tracked headless smoke test. Successful machine writes land with
`metadata.door = 'service'` and `metadata.sub = <verified client subject>`;
interactive user writes remain `door = 'funnel'`.

## Observability (Pattern B)

Once Funnel is live, the box has a public surface for the first time — this
stack measures it without giving an edge parser a route to the corpus.

**Two clusters, no shared Funnel schema**

- **Corpus `postgres`** holds memories, sessions, and `mcp_auth_events`. It
  deliberately has no `funnel_access_*` relation and rejects the sink-only
  `openbrain_ingester`, `openbrain_monitor`, `openbrain_logs_rollup`, and
  `openbrain_logs_backup` role names.
- **`log-sink`** is plain `postgres:17-alpine` with exactly `funnel_access_log`
  and `funnel_access_summary`. It uses `network_mode: none`,
  `listen_addresses=`, no published port, and SCRAM on its shared unix socket.
  The ingester also has `network_mode: none` and reaches only that socket.
- Caddy JSON access logs still roll at 10 MB × 5 with a 30-day age cap.
  `mcp_auth_events` records the application-side auth decision separately,
  including verified identities on admitted requests.

Raw request metadata is intentionally disposable after 30 days; daily aggregates
retain 365 days. The sink has its own administrative-only superuser, INSERT-only
ingester, DML rollup, optional raw-table monitor, and optional aggregate-only
`openbrain_logs_backup` credentials. The Qubes deployment uses that last
identity through a fixed app-initiated qrexec service; this single-host Pattern
B recipe does not install a scheduler or transport for it by default. The
superuser is used for init, adoption, upgrades, and explicit checks, but is
never passed to a long-running client service. No sink credential is passed to
the corpus container. Create the configured `LOG_SINK_SOCKET_DIR` before first
start and keep its absolute path short enough for a unix socket.

**What's NOT logged:** no `Authorization`/`x-brain-key`/`Cookie` values
(redacted by Caddy's `format filter`), no request bodies, no query strings, and
no JWT contents.

**Daily summaries.** The wrapper requires one explicit target; the target fixes
the SQL, role, database, Compose service, report prefix, and transport together:

```sh
# Funnel rows + 30d/365d sink retention
SUMMARY_TARGET=sink ../../scripts/funnel_daily_summary.sh

# Auth decisions + corpus retention
SUMMARY_TARGET=corpus ../../scripts/funnel_daily_summary.sh
```

Run them as separate cron/systemd jobs so one cluster's outage does not suppress
the other's retention pass. `SUMMARY_BACKEND=compose` is the default and enters
`log-sink` or `postgres` respectively. Reports land under `SUMMARY_DIR` (default
`~/openbrain-funnel-summaries`) as `funnel-summary-YYYYMMDD.md` and
`auth-events-summary-YYYYMMDD.md`. Exclude both hidden staging prefixes
(`/.funnel-summary-*` and `/.auth-events-summary-*`) from replication; final
reports have no leading dot. The Qubes split ships separate user units and
scoped env files in `deploy/qubes/{ingress-qube,app-qube}/`.

When `deploy/qubes/docker-compose.external-db.yml` parks the bundled corpus
service, keep the sink job on `SUMMARY_BACKEND=compose`, but configure the
corpus job with `SUMMARY_BACKEND=postgres`, the external `DB_HOST`, and its
scoped `OPENBRAIN_AUTH_ROLLUP_PASSWORD`. There is intentionally no local
`postgres` container for the corpus target to enter in that overlay.

**Ad-hoc queries use the owning cluster.** For Funnel rows, enter the sink with
its rollup or monitor role:

```sh
docker compose --env-file .env exec -T log-sink sh -c \
  'PGPASSWORD="$OPENBRAIN_LOGS_ROLLUP_PASSWORD" exec psql -w -h /var/run/postgresql -U openbrain_logs_rollup -d "$POSTGRES_DB"'
```

Then query `funnel_access_log` / `funnel_access_summary`. Query
`mcp_auth_events` through the corpus's `openbrain_readonly` or dedicated
`openbrain_auth_rollup` role. There is no role that can join Funnel metadata to
thoughts because no cluster contains both relation sets.

The Caddy field discipline and report contents are detailed in
[Funnel MCP perimeter](../../docs/funnel-mcp-perimeter.md); the role and
transport boundary is in [Security model](../../docs/security-model.md).

## Upgrade Caddy

Work in `deploy/compose-tailnet` with the existing `.env`. Save a copy of
`Caddyfile` outside the repository, then update the checkout. Run this block
while the old proxy is still running. It tags the running image because Docker
can discard it when Compose replaces the container. Keep the printed image names
with the saved Caddyfile.

The build downloads Go modules. Recreating Caddy briefly interrupts both doors.

Plain `up -d` can reuse the old image. Even `--build` alone can leave the
existing container running on Compose 2.38.2. Force recreation to pick up both
the rebuilt binary and any replacement of the bind-mounted Caddyfile.

```bash
(
set -e
cid=$(docker compose --env-file .env ps -q caddy)
old=$(docker inspect -f '{{.Image}}' "$cid")
name=$(docker inspect -f '{{.Config.Image}}' "$cid")
docker image tag "$old" "localhost/ob1-caddy:rollback-$cid"
printf 'Rollback image %s, original name %s\n' "localhost/ob1-caddy:rollback-$cid" "$name"

docker compose --env-file .env up -d --no-deps --build --force-recreate --wait caddy
docker compose --env-file .env exec -T caddy caddy version
docker compose --env-file .env exec -T caddy caddy build-info | grep -E '^go[[:space:]]|golang.org/x/net[[:space:]]'
sha256sum Caddyfile
docker compose --env-file .env exec -T caddy sha256sum /etc/caddy/Caddyfile
)
```

Check for Caddy 2.11.9, Go 1.27.5, `golang.org/x/net` v0.64.0 and matching file
hashes. Then [verify both doors](#verify-the-oauth-door--allowlist) and make an
authenticated call through the Funnel. A proxy-only upgrade requires no database
migration.

To roll back, restore the saved Caddyfile and run
`docker image tag <rollback-image> <original-name>` with the two printed names.
Repeat only the `docker compose up` line with `--no-build --pull never` in place
of `--build`. Verify the previous version, file hash and both doors again.

## Upgrading an existing deployment

If this release also changes the proxy, [upgrade Caddy](#upgrade-caddy) during
the maintenance window. The application and database steps below do not rebuild
it.

Postgres only runs `db/` init scripts on a **fresh data directory** — schema
changes after first deploy need manual application.

Pattern B executes the wrapper and rollup SQL directly from this checkout, so
updating the checkout refreshes both (unlike the ingress-qube installed copies).
Pause the sink-summary cron/timer from the checkout update through the
assertion; an accidental run in that mixed-version window fails transactionally,
and the next run after a completed upgrade can safely cover the same work.

**Existing log-sink status-class migration.** Before recreating an existing
Pattern-B sink, stop its only writer, reapply the idempotent schema/grant owner,
and stream the same generated-column migration used by fresh init. Then run the
completed-catalog assertion:

```sh
docker compose --env-file .env --profile pattern-b stop log-ingester

docker compose --env-file .env --profile pattern-b exec -T --user postgres log-sink sh -eu -c '
  PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -w \
    -h /var/run/postgresql -U "${POSTGRES_USER:-postgres}" \
    -d "${POSTGRES_DB:-openbrain_logs}" -v ON_ERROR_STOP=1 -f -
' < ../../db/log-sink/01-log-sink.sql

docker compose --env-file .env --profile pattern-b exec -T --user postgres log-sink sh -eu -c '
  PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -w \
    -h /var/run/postgresql -U "${POSTGRES_USER:-postgres}" \
    -d "${POSTGRES_DB:-openbrain_logs}" -v ON_ERROR_STOP=1 -f -
' < ../../db/log-sink/02-log-sink-status-class.sql

docker compose --env-file .env --profile pattern-b exec -T --user postgres log-sink sh -eu -c '
  PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -w \
    -h /var/run/postgresql -U "${POSTGRES_USER:-postgres}" \
    -d "${POSTGRES_DB:-openbrain_logs}" -v ON_ERROR_STOP=1 -f -
' < ../../db/log-sink/02-log-sink-assertion.sql
```

The schema/grant replay grants database `TEMPORARY` directly to the rollup role,
so it survives installations that revoke PostgreSQL's stock `PUBLIC` default.
The generated column backfill and its 10-second lock timeout are one
transaction; a busy sink fails without a partial change, and a second successful
run is a no-op. Do not recreate the sink or restart the writer unless the
assertion prints `log sink: authorization/topology invariants OK`. If the
existing volume predates `.openbrain-log-sink-init-complete`, adopt it before
recreation:

```sh
COMPOSE_DIR="$PWD" ../../scripts/adopt-log-sink-marker.sh
docker compose --env-file .env --profile pattern-b up -d --no-deps --force-recreate --wait log-sink
SUMMARY_TARGET=sink ../../scripts/funnel_daily_summary.sh
docker compose --env-file .env --profile pattern-b up -d --no-deps log-ingester
```

For a volume that already had the marker, use the same final three commands
without the adoption helper. Resume the paused summary scheduler only after the
foreground summary exits zero. The helper validates but never migrates, so the
schema/grant replay and status-class step always come first.

**Adopting the `COMPOSE_PROJECT_NAME` line** (stacks whose `.env` predates it):
set it to the name `docker compose ls` reports for your running stack, not
necessarily the example's default. A changed project name strands the running
containers and re-homes named volumes — including `postgres_data` — to a fresh,
empty project.

Filtered provenance search requires pgvector `0.8.0` or newer. Before updating
the MCP container against an existing data directory, check the installed
extension version:

```bash
docker compose --env-file .env exec -T postgres \
  psql -U postgres -d openbrain -tAc \
  "SELECT extversion FROM pg_extension WHERE extname = 'vector';"
```

If the result is older than `0.8.0`, first update the pgvector package or
Postgres image so it provides a current extension, then upgrade and verify the
database extension before restarting MCP:

```bash
docker compose --env-file .env exec -T postgres \
  psql -U postgres -d openbrain -c "ALTER EXTENSION vector UPDATE;"
docker compose --env-file .env exec -T postgres \
  psql -U postgres -d openbrain -tAc \
  "SELECT extversion FROM pg_extension WHERE extname = 'vector';"
```

**New schema files** (corpus observability, sessions, hybrid search, spaces,
metadata degradation audit, native-token storage) apply cleanly and are
idempotent. Arc B's `09` is intentionally different: it permanently removes the
legacy Funnel shape and refuses to run while either old table is nonempty.

For a pre-Arc-B Pattern B stack, first add fresh values for
`LOG_SINK_SUPERUSER_PASSWORD` and `OPENBRAIN_LOGS_ROLLUP_PASSWORD`, choose a
short absolute `LOG_SINK_SOCKET_DIR`, and keep/set fresh sink-only ingester and
optional monitor passwords. Then:

1. Stop the old log-ingester, build its new socket-only image, create the socket
   directory, start `log-sink`, recreate the ingester, and verify a new request
   row lands in `openbrain_logs`. The durable Caddy log plus existing cursor
   bridges the short cutover; the new sink does not replay already-consumed
   historical files. The sink becomes healthy only after its final assertion
   writes the durable init-completion marker.

   ```sh
   docker compose --env-file .env stop log-ingester
   docker compose --env-file .env build log-ingester
   mkdir -p /the/exact/absolute/path/set-as-LOG_SINK_SOCKET_DIR
   docker compose --env-file .env --profile pattern-b up -d --wait log-sink
   docker compose --env-file .env logs log-sink | grep -E 'log sink: authorization/topology invariants OK|init completion marker written'
   docker compose --env-file .env --profile pattern-b up -d --no-deps log-ingester
   ```

2. Export **both** corpus tables to trusted encrypted storage, record their row
   counts/checksum, and verify the archive (prefer a scratch restore). Follow
   the concrete archive procedure in
   [db-qube/README.md](../qubes/db-qube/README.md#retiring-the-ingress-qubes-old-access-existing-installs),
   substituting this container-local superuser path.
3. Explicitly `TRUNCATE public.funnel_access_log` and
   `public.funnel_access_summary` in the corpus. Do not skip the frozen summary
   just because the raw table is empty. Replace/update both
   `~/.config/funnel-summary.env` and `~/.config/funnel-monitor.env` for the new
   target/socket configuration before enabling their next timer occurrence; the
   retired knobs deliberately make stale files fail closed.

Now run the block below from this directory with the running stack's `.env`
present — its `COMPOSE_FILE` and `COMPOSE_PROJECT_NAME` values let each
migration command resolve the running project (§"Start the stack"). The flag
stays on those commands for invocation consistency; it becomes load-bearing on
`build`, `stop`, and `up`, which render the model. Build the replacement images
while the current MCP is still serving, then quiesce MCP before replaying
`04-sessions.sql`: its narrowed grants are incompatible with pre-1.24 session
recapture SQL. Leave MCP stopped if any migration or the final assertion fails.
The block is a fail-fast subshell: `set -e` prevents `stop` after a failed build
and prevents `up` after any failed stop, migration, or assertion. The spaces
migration is not a cheap no-op on reapplication; it rebuilds its fingerprint
index each time:

```bash
(
set -e
docker compose --env-file .env build mcp log-ingester subject-admin token-admin
# 1.25.0+: set OPENBRAIN_AUTH_ROLLUP_PASSWORD in .env and create/rotate the
# dedicated role before 02-observability.sql grants to it.
bash ../../scripts/upgrade-enable-auth-rollup-role.sh .
# Set a distinct OPENBRAIN_TOKEN_ADMIN_PASSWORD in THIS directory's .env first.
COMPOSE_DIR="$PWD" bash ../../scripts/upgrade-enable-token-admin-role.sh
docker compose --env-file .env stop mcp
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/02-observability.sql
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/04-sessions.sql
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/05-hybrid-search.sql
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/06-spaces.sql
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/07-metadata-degradation.sql
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/08-access-tokens.sql
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/09-retire-corpus-funnel.sql
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/10-thought-mutations.sql
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/11-session-update-grants.sql
docker compose --env-file .env exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/12-auth-audit-grants.sql
docker compose --env-file .env exec -T postgres psql -X --single-transaction -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/13-oauth-subjects.sql
docker compose --env-file .env exec -T postgres \
  psql -X --single-transaction -v ON_ERROR_STOP=1 -U postgres -d openbrain \
  < ../../db/14-native-token-principals.sql
# Migrations 15, 16, and 17 manage their own transactions. Assert only after
# they commit. 17 redefines objects 06/10/15/16 create, so it always runs after
# them.
docker compose --env-file .env exec -T postgres \
  psql -X -v ON_ERROR_STOP=1 -U postgres -d openbrain \
  < ../../db/15-embedding-index.sql
docker compose --env-file .env exec -T postgres \
  psql -X -v ON_ERROR_STOP=1 -U postgres -d openbrain \
  < ../../db/16-thought-metadata-revisions.sql
docker compose --env-file .env exec -T postgres \
  psql -X -v ON_ERROR_STOP=1 -U postgres -d openbrain \
  < ../../db/17-forget-thoughts.sql
docker compose --env-file .env exec -T postgres \
  psql -X -v ON_ERROR_STOP=1 -U postgres -d openbrain \
  < ../../db/03-grants-assertion.sql
# First upgrade to database admission: import while MCP is still stopped.
docker compose --env-file .env --profile tools run --rm subject-admin import-env --json
docker compose --env-file .env --profile tools run --rm subject-admin list --json
# Compare every subject/kind with the intended inventory, including revoked rows.
# Remove both legacy subject variables from .env after successful verification.
read -r -p 'Inventory verified and legacy env lists removed? Type verified: ' admission_review
test "$admission_review" = verified
# Keep MCP stopped while replacing the embedding backend.
docker compose --env-file .env up -d --no-deps ollama
)
```

For **1.28.0**, keep all corpus writers/search consumers stopped and complete
the
[superuser backfill plan and activation](../../docs/embedding-limits.md#compose-backfill-runner)
with the validated runtime. For an external Ollama, replace the last command
with its coordinated runtime switch. Require successful activation before:

```bash
docker compose --env-file .env up -d
```

For **1.29.0** from 1.28, there is no new migration. Keep MCP stopped and run
the one-time
[`--relabel auto`](../../docs/embedding-limits.md#upgrading-a-128-generation-to-129-relabel)
with the new image instead of the backfill. If its identity, coverage or
vector-sample check fails, it changes nothing; run the backfill instead. Then
start MCP as above. An older release upgrading straight to 1.29 uses the
backfill, which activates the 1.29 contract directly. From 1.29 on, an Ollama
upgrade with the same model manifest needs no index work.

For **1.30.0**, the block above also applies migration 16, which only admits the
`metadata` change kind in thought revision history; it rewrites no rows. There
is no backfill or relabel; start MCP as above. The optional, maintenance-only
[metadata reclassifier](../../docs/metadata-degradation-monitoring.md#reclassifying-legacy-and-stub-thoughts)
requires it and can run while MCP serves.

For **1.31.0**, the block above also applies migration 17, which adds
`forget_thought` / `restore_thought`: a `forgotten_at` marker, a restrictive
policy hiding forgotten thoughts from the application role, a fingerprint index
over live rows only, the two helpers, and forgotten-row filters in the search
and move helpers. It rewrites no rows; the index rebuild takes a brief lock. The
1.31.0 capture upsert names the new index, and older servers cannot capture once
it exists, so keep MCP stopped until the migration and assertion pass. Migration
17 always runs after 06, 10, 15, and 16. Once it is in place, replaying 06 or 16
leaves its index and change-kind CHECK alone, so later upgrades replay cleanly
after thoughts have been forgotten; replaying 06, 10, or 15 still restores an
unfiltered search or move helper, so re-run 17 after them — the assertion and
boot probe refuse that catalog. [Back up](../compose-local/README.md#backups)
before applying it: rolling back to 1.30.0 or earlier afterwards means restoring
that backup (and losing later writes). A 1.30.0 server starts against the
migrated catalog but every capture fails. The
[metadata reclassifier](../../docs/metadata-degradation-monitoring.md#reclassifying-legacy-and-stub-thoughts)
now requires migration 17 as well. See
[Forgetting and restoring thoughts](../../docs/spaces.md#forgetting-and-restoring-thoughts).

Upgrading to **1.27.0**: migration 14 is required even though Pattern B keeps
native tokens disabled. Apply it in a transaction, then migrations 15 and 16 and
the final grants assertion, as above. Keep MCP stopped if any step fails.
Replaying 08 without finishing with 14 restores the retired principal-less
registration function and fails the assertion. After 14, the 1.26.0 server and
token-creation CLI no longer match the catalog; restarting the old image
requires the
[native-token schema rollback](../../docs/native-access-tokens.md#rollback), not
just restoring its image tag.

Upgrading to **1.25.0+**: provision `openbrain_auth_rollup` with the helper in
the block, then apply `12-auth-audit-grants.sql` and the completed-catalog
assertion before rolling the server. The migration removes auth-event
UPDATE/DELETE from `openbrain_app`; the new role receives SELECT/DELETE on
`mcp_auth_events` only, so retention no longer shares the request-path
credential. Both the boot probe and assertion reject the historical broad app
grant or a widened rollup role.

Upgrading to **1.24.0+**: `11-session-update-grants.sql` (database owner)
removes table-wide session UPDATE, grants only the parent refresh/status
columns, and removes artifact UPDATE entirely. The server boot probe refuses the
historical grant shape; apply the migration and completed-catalog assertion
before rolling the server. Pre-1.24 recapture SQL still assigns the protected
audience columns and therefore fails after the grant change; the sequence above
builds first and stops MCP before that incompatible window begins.

Upgrading to **1.22.0+**: `10-thought-mutations.sql` (superuser) adds the
append-only `thought_revisions` history and the `memory_scope.move_thought`
helper behind the new `update_thought` / `move_thought` tools and their REST
routes, and narrows `openbrain_app`'s `UPDATE` on `thoughts` to the content
columns (the grants assertion now rejects the old table-wide grant); the
server's boot probe refuses to start without it. See
[Memory spaces](../../docs/spaces.md#correcting-and-moving-thoughts).

The block includes the **first transition to database admission**. On later
upgrades, once the legacy lists are removed, omit only `import-env`; still run
`list --json` and verify the inventory before the roll. A skipped import means
rows already exist, including possibly revoked rows; it does not prove that
every intended subject was migrated. Leave MCP stopped if verification fails.

The **1.20.0 audit migration**: `02-observability.sql` in the block above also
converges `mcp_auth_events` to the allowed+denied audit shape in place (the new
server's boot probe refuses the old denied-only shape, so don't skip it).
Release 1.20 used an environment allowlist; current upgrades instead require
migration 13 and verified admission rows **before** `up -d`, as shown above.

`05-hybrid-search.sql` backfills a stored text-search column under an
access-exclusive lock that is held through both regular GIN index builds until
commit, blocking searches and captures for the migration's duration. Use a full
application maintenance window on a large corpus, budget disk for the column
plus both indexes, and apply it before starting the hybrid-query server. The
updated server's boot probe refuses to start until both indexes exist. See
[Hybrid thought search](../../docs/hybrid-search.md) for the index and threshold
contracts.

`06-spaces.sql` requires PostgreSQL 15 or newer and must run as the `postgres`
superuser. It backfills existing thoughts/sessions into the `default` workspace,
rebuilds fingerprint uniqueness per audience, and forces RLS. It also takes
table locks, so keep the maintenance window active through it and apply it
before starting the scoped server. Reapplication requires the same lock window
and index headroom. The boot probe checks the registry, columns, indexes,
application policies, forced-RLS flags, and scoped search function. See
[Memory spaces](../../docs/spaces.md).

`07-metadata-degradation.sql` adds an append-only, content-free classification
audit, a transactional notification outbox, and the singleton delivery ledger.
It does not rewrite `thoughts` or build an index over that table. Apply it
before server 1.16.0; the boot probe refuses a partial catalog. See
[Metadata degradation monitoring](../../docs/metadata-degradation-monitoring.md)
for audit queries and optional Pushover/ntfy configuration.

`08-access-tokens.sql` and, from 1.27.0, `14-native-token-principals.sql` are
required by the server catalog probe, but the public Pattern B override pins
`ENABLE_NATIVE_TOKENS=false` and clears the static key, so every `x-brain-key`
remains rejected. Its dedicated administrator role may remain `NOLOGIN` only
when no credential administration is needed. The current OAuth admission
lifecycle uses this same administrator and needs its provisioned login even
though native-token HTTP authentication remains disabled. See
[Native access tokens](../../docs/native-access-tokens.md#existing-database-upgrade).

The two old role-upgrade helper names remain only as fail-closed tombstones.
Never run them to provision the corpus: sink roles are created exclusively by
`db/log-sink/00-log-sink-roles.sh` on a fresh `log-sink` data volume.

The full `up -d` matters on the upgrade path: it creates services newly defined
since the last deploy (e.g. `log-ingester`) as well as recreating changed ones.

For an MCP code-only rollout with no schema, embedding-contract or edge change,
and an already activated current embedding generation, run:

```bash
docker compose --env-file .env build mcp && \
  # If OAuth is enabled, complete docs/oauth-subjects.md import/enrollment first.
docker compose --env-file .env up -d --no-deps mcp
```

This recreates the MCP container without restarting Postgres, Ollama, Caddy, or
the log ingester.

**Edits to existing init files** (a tightened grant, a new role) silently
_don't_ reach an already-initialized DB. The drift check is read-only and safe
to run any time as a database superuser (needed for HBA-file inspection):

```bash
docker compose --env-file .env exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U postgres -d openbrain < ../../db/03-grants-assertion.sql
```

A non-zero exit means a completed-catalog invariant failed. Prefer a targeted
fix (e.g. `REVOKE DELETE ON public.thoughts FROM openbrain_app;`). For a
wholesale re-sync, use the complete
[upgrade procedure](#upgrading-an-existing-deployment) and its maintenance
window, role provisioning, migrations through 16, final assertion, and offline
embedding backfill/activation before MCP restarts. If repairing base-schema
drift requires reapplying `01-schema.sql`, insert it immediately before that
procedure's `02-observability.sql` step. Never run `01` alone, since its
REVOKE-all block strips observability grants until `02` restores them.
Migrations 15 and 16 manage their own transactions; the assertion runs after
they commit.

To retire the unused historical thought-search RPC without a full schema replay,
run
`DROP FUNCTION IF EXISTS match_thoughts(vector, double precision, integer, jsonb);`
as the database owner during the next maintenance window.

## Key rotation

This OAuth-only deployment has no `MCP_ACCESS_KEY` to rotate. Rotate interactive
client secrets in the provider and re-paste them into the hosted connector.
Rotate each M2M secret in the provider and the corresponding agent secret store,
verify the new credential, then revoke the old one; nothing in this stack stores
either secret. Secret rotation alone leaves already-issued JWTs usable until
expiration. Use `subject-admin revoke` for immediate subject-wide rejection on
the next request; individual JWTs have no per-token introspection/revocation.

## Database-backed OAuth admission

Use the [complete upgrade procedure](#upgrading-an-existing-deployment),
including migrations through 16 and embedding activation before MCP starts. At
its admission stage, import or explicitly enroll existing OAuth subjects with
the tools-profile `subject-admin` CLI. Follow
[OAuth subject admission](../../docs/oauth-subjects.md) for the dedicated
administrator setup, identity verification and authentication rollback details.
Legacy `OAUTH_ALLOWED_SUBJECTS` / `OAUTH_SERVICE_ACCOUNT_SUBJECTS` values are
transition inputs only; they no longer authorize or classify requests. After
import, remove them from the deployment environment. Enrollment and revocation
then apply on the next request without restarting the server.
