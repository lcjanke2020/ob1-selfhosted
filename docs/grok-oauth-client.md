# Connecting Grok CLI to an OAuth deployment

The public Funnel branch always requires OAuth. Single-host
[Pattern B](../deploy/compose-tailnet/README.md) also uses OAuth on the tailnet;
[split Qubes](../deploy/qubes/README.md) can optionally enable
[native tokens](native-access-tokens.md) on its private branch. This guide
covers the OAuth client path. The
[compose-tailnet runbook](../deploy/compose-tailnet/README.md#connect-claudeai--claude-mobile)
covers connecting **claude.ai / Claude mobile** (a confidential client),
[codex-oauth-client.md](codex-oauth-client.md) covers a local **Codex CLI** (a
public PKCE client with a fixed loopback port),
[kimi-code-oauth-client.md](kimi-code-oauth-client.md) covers **Kimi Code CLI**
(DCR-only interactive login, or an M2M wrapper), and
[antigravity-oauth-client.md](antigravity-oauth-client.md) covers **Google
Antigravity CLI (`agy`)** (a pre-registered public PKCE client with a fixed
HTTPS paste-code redirect). This doc covers **Grok CLI**: a **public PKCE client
with a pre-registered `clientId`, no client secret, no DCR window, and a fixed
loopback redirect**.

> **Tenant membership control comes first.** Whoever can become a user of your
> tenant can request tokens for any API its applications are authorized for —
> decide who may enroll _before_ wiring up any client, and verify who has
> actually enrolled with the Management API rather than the dashboard. The traps
> (an open social connection has **no** sign-up toggle; Domain-Level promotion
> outlives a DCR window) are in
> [auth0-setup-dangers.md](auth0-setup-dangers.md).

The procedure below registers a local Grok CLI process as an Open Brain client
over OAuth. It configures **no** `x-brain-key`, **no** static `headers`, **no**
bearer token, and **no** client secret.

Verified end-to-end on **2026-12-17** with **Grok CLI 2.0.21** on a
tailnet-connected Linux host against an OAuth-only deployment: pre-registered
Auth0 Native application, fixed loopback callback, `openid` and `offline_access`
granted, a `refresh_token` stored next to the access token, read-only
`thought_stats` and `session_list` calls succeeding, and a `session_capture`
stamped `source = 'funnel'`. The sign-in was completed from `/mcps` in the TUI.
The daemon wrote tokens to `~/.grok/agent-host/grok-mcp/mcp-auth.json` at mode
`0600`. Grok's own user guide names `~/.grok/mcp_credentials.json`; that file
was not created on this run.

> **Scope: Auth0, as we run it today.** This documents the one OAuth provider
> and flow this project operates — **Auth0**, with a Native/public PKCE client.
> The server isn't Auth0-specific: it validates RS256 JWTs against the single
> issuer and audience _you_ configure
> ([funnel-mcp-perimeter.md](funnel-mcp-perimeter.md)), and Grok speaks standard
> OAuth 2.0 + PKCE, so other OIDC providers should work as well. **If you wire
> Grok CLI to another provider and want to contribute it back, a PR is
> welcome.**

> **Never put access tokens, refresh tokens, authorization codes, client
> secrets, or the contents of the OAuth token store into git, issue comments,
> shell transcripts, or test artifacts.** The authorization URL belongs in that
> list too: it carries live `state` and PKCE values. The operator runs the
> sign-in in their own terminal. An agent must not start it.

## Boundaries

- This covers a **locally running Grok CLI** that can already reach the
  deployment's `.ts.net` MCP URL. On a tailnet-connected host, MagicDNS resolves
  that hostname to the server's private tailnet address, so requests land on
  Caddy's `@tailnet` branch even when the same hostname is also published
  through Funnel. OAuth still terminates at the provider, and the server still
  validates issuer, audience, signature, expiry, and active subject admission —
  the tailnet path is not an auth bypass.
- The redirect is a loopback URL, `http://127.0.0.1:<port>/callback`, with no
  server-specific suffix. The browser that finishes sign-in has to reach **that
  machine's** loopback. A browser on another computer hits a different
  `127.0.0.1` unless you forward the port first.
- This does **not** authorize a hosted or cloud agent that connects from someone
  else's egress. The public Funnel edge stays limited to the ranges your
  deployment allowlists; keep public cloud ingress disabled unless an automated
  egress allowlist is independently verified.
- For a **local single-box Compose install** — or a split-Qubes tailnet branch
  with [native access tokens](native-access-tokens.md) explicitly enabled — you
  can skip OAuth and pass the token in `headers` instead (`x-brain-key`). A
  native token is a live credential. Do not pass a literal token to
  `grok mcp add --header`: that command stores the header value as written, so a
  literal token is saved verbatim and kept in shell history. A single-quoted
  `${ENV_VAR}` is stored as the reference and expanded when the config loads.
  Write `~/.grok/config.toml` directly, mode `0600`, and prefer that reference
  over a literal token. Do not put the token in a project `.grok/config.toml`.
  On OAuth-only deployments (single-host Pattern B and default Qubes),
  `x-brain-key` is disabled.

## Prerequisites

1. Confirm the protected resource is healthy and advertises the expected issuer:

   ```bash
   curl -i https://homebox.tailnet-name.ts.net/mcp
   curl -sS https://homebox.tailnet-name.ts.net/.well-known/oauth-protected-resource/mcp
   ```

   The first should return `401` with a `WWW-Authenticate: Bearer` challenge;
   the second should name the exact MCP URL as `resource` and your Auth0 tenant
   as its authorization server, and omit `scopes_supported`.

2. Confirm the installed Grok CLI version:

   ```bash
   grok --version
   ```

   This guide was verified on **2.0.21**. That build's version line also prints
   `public 1.0.112` and `[unified]`. The installer at
   `https://x.ai/cli/install.sh` follows the stable channel, which was
   **1.0.112** on 2026-12-17 (`https://x.ai/cli/stable`). **2.0.21** is the
   unified build (`https://x.ai/cli/unified/latest` on that date), installed
   from `https://x.ai/cli/unified/install.sh`.

3. In **Auth0 Dashboard → Settings → Advanced**, enable **Resource Parameter
   Compatibility Profile** so Auth0 treats the standards-based OAuth `resource`
   parameter as the API audience.

4. In the Open Brain **Auth0 API → Settings**, enable **Allow Offline Access**.
   Auth0 returns a refresh token only when the API permits offline access, the
   client permits the `refresh_token` grant, and the authorization request
   includes `offline_access`.

5. If this is the first time your Auth0 user subject authenticates to Open
   Brain, ensure that `sub` has an active admission row via `subject-admin`
   ([oauth-subjects.md](oauth-subjects.md)); otherwise the server answers `401`
   even after a successful Auth0 sign-in.

## Auth0 application setup (pre-registered Native client)

Create a dedicated Auth0 **Application** with:

- Type **Native**, Token Endpoint Authentication Method **None**, **no client
  secret**.
- Grants: **Authorization Code + PKCE** and **Refresh Token**.
- **Allowed Callback URLs**, exactly:

  ```text
  http://127.0.0.1:4323/callback
  ```

  `4323` is an example that stays off the port in the
  [Codex guide](codex-oauth-client.md) (`4321`). Pick any free loopback port and
  register **that** URI. Grok's redirect has no extra path segment, so the
  registered string is the whole callback. Auth0 treats `localhost` and
  `127.0.0.1` as different hosts. Leave Grok's `redirectHost` unset so it stays
  `127.0.0.1`, and register that host.

- The intended login connection enabled **for this application only** — with its
  membership control decided first (see
  [auth0-setup-dangers.md](auth0-setup-dangers.md)).
- If the API's user-delegated access policy is `require_client_grant`
  ([auth0-setup-dangers.md](auth0-setup-dangers.md), check 5): a
  **User-Delegated Access grant** for this application. Without it, Auth0 will
  not issue this application an access token for the API; inspect **Monitoring →
  Logs** for the actual failure. Under the default allow-all policy no grant is
  needed.

Do **not** repurpose a confidential Regular Web Application (such as a claude.ai
custom connector): Grok CLI is a public client and should not hold a client
secret. Copy the value explicitly labeled **Client ID** from the Native
application's Settings page (not Auth0's 24-character internal Application ID),
and leave any client secret unset.

> **Reusing an existing Native application:** If you already maintain an Auth0
> Native application for local Codex or Claude Code clients, adding
> `http://127.0.0.1:4323/callback` to its Allowed Callback URLs also works. A
> dedicated Native application per client is still cleaner because it keeps
> audit logs and revocation boundaries separate.

Register the callback **before** the first sign-in. With `callbackPort` set, the
redirect is determined by the config, so there is no need to start a login just
to learn the URI. This route requires **no DCR** and **no Domain-Level
connection** promotion. Omit `clientId` and Grok registers a new client on each
sign-in instead. Pre-registering avoids opening that window.

## Configure

`grok mcp add` on 2.0.21 can write the URL, and it has no flag for the client
id, callback port, or scopes. Write the server entry directly in
`~/.grok/config.toml` (user scope, so the client id stays out of a shared
project file):

```toml
[mcp_servers.openbrain]
url = "https://homebox.tailnet-name.ts.net/mcp"
enabled = true

[mcp_servers.openbrain.oauth]
clientId = "<oauth-native-client-id>"
callbackPort = 4323
scopes = ["openid", "offline_access"]
```

`scopes` is a string array inside the `oauth` table. Do **not** also set the
older top-level `oauth_client_id`: Grok treats that key as a replacement for the
whole `oauth` table, so the callback port and scopes would be dropped. Leave
`redirectHost` unset. Setting it to `localhost` or `::1` changes the redirect,
and the Auth0 callback list has to match the new string exactly.

Name the server `openbrain`. Confirm the entry has no `headers`, no
`bearer_token_file`, no `bearer_token_env_var`, and no `clientSecretEnvVar`.

Then make the config owner-only and confirm Grok loaded the server:

```bash
chmod 600 ~/.grok/config.toml
grok mcp list
```

`grok mcp list` should show `openbrain` and the MCP URL. A session that was
already running when you edited the file does not see the new server until you
press `r` in `/mcps` or start a new session.

## Sign in

The operator does this in their own Grok TUI, on the machine that will call Open
Brain. When Grok's background service runs the session, sign in from `/mcps`. On
2.0.21, after that sign-in succeeded, `grok mcp doctor` still reported
`needs sign-in` and said to sign in from `/mcps`. It does not read the sign-ins
that service keeps. A tool call in the session that signed in is the check that
the grant works.

Do not use `grok mcp login` for that sign-in. On 2.0.21 the command tells a
daemon session it cannot sign in there, because the background service keeps the
MCP sign-ins. Doctor may still name `grok mcp login`. That hint is for a sign-in
the service does not keep.

1. Open `/mcps`. Press `r` if you just edited `config.toml` and you only need
   the server list to refresh. On the daemon route, `callbackPort`, `clientId`,
   and `scopes` take effect in a session new enough to read them. An older
   session still signs in on `127.0.0.1` and a free port. If the authorization
   URL's `redirect_uri` is not `http://127.0.0.1:<callbackPort>/callback`, quit
   and start a new session, then sign in again. Auth0 reports that as
   `Callback URL mismatch` even when the registered callback is already right.
2. Select `openbrain` and press `i`. Leave that panel open. It listens on
   `127.0.0.1:4323` and shows the authorization URL. Press `c` to copy it, or
   `s` to show it as one line and copy that. A wrapped copy can drop the query
   string. Never paste the URL into chat, issues, logs, or a committed file.
3. Open that exact URL in a browser on **the same machine**. With no display,
   Grok does not launch one; the panel still holds the URL. From another
   computer, forward the callback port before opening the URL and keep that
   session up until the browser returns:

   ```bash
   ssh -N -o ExitOnForwardFailure=yes \
     -L 127.0.0.1:4323:127.0.0.1:4323 user@grok-host
   ```

   Pin the listen address. On OpenSSH 10.2p1, `-L 4323:127.0.0.1:4323` while
   `127.0.0.1:4323` is already taken still listens on `[::1]:4323`, prints
   `Address already in use` for the IPv4 bind, and stays up.
   `ExitOnForwardFailure` does not fire, so a browser that calls back on
   `127.0.0.1` hits the other process. The same OpenSSH exits when the forward
   is pinned to `127.0.0.1` and that address is taken. Without
   `ExitOnForwardFailure`, ssh also stays up when it cannot bind the port at
   all. PKCE stops the code from being redeemed, but the sign-in stalls.
4. Complete Auth0 sign-in and consent. The panel clears when the callback is
   accepted, and that session can call the tools without a further restart.

If `callbackPort` is already taken, the sign-in fails instead of moving to
another port. Free `4323`, or pick a new port, update both the config and the
Auth0 callback, and start the sign-in again.

## Credential store and refresh-token check

On the 2.0.21 daemon route the token file was
`~/.grok/agent-host/grok-mcp/mcp-auth.json`, mode `0600`. A `/mcps` sign-in on
that route writes this file. The user guide also names
`~/.grok/mcp_credentials.json`. This sign-in did not create it. When another
sign-in does, that file keeps the grant under `token_response` rather than
`tokens`, and the check below would report no refresh token. Do not point the
check at it:

```bash
token_file=$HOME/.grok/agent-host/grok-mcp/mcp-auth.json
stat -c '%a %U:%G %n' "$HOME/.grok/config.toml" "$token_file"
```

Expect `600` and your own user and group. This keys-only check prints key names,
whether a refresh token is present, and the granted scope string. It does not
print token values. An entry that is not an object, such as a top-level
`version` number, is skipped, so one odd entry does not stop the rest of the
file from printing. The scope expression accepts only a short token of letters,
digits, underscores, and spaces, so a value that does not look like a scope is
replaced rather than shown. The server label stops at `@` and drops a URL
suffix:

```bash
jq 'to_entries
  | map(select(.value | type == "object"))
  | map(
      ((.value.tokens | objects) // {}) as $t
      | {
          server: (.key | split("@")[0] | sub(":https?://.*$"; "")),
          token_keys: ($t | keys),
          scope: (
            if ($t.scope | type) == "string"
              and ($t.scope | test("^[A-Za-z0-9_ ]+$"))
              and (($t.scope | length) < 80)
            then $t.scope
            else "(not a scope string)"
            end
          ),
          refresh_present: ($t | has("refresh_token"))
        }
    )' "$token_file"
```

On **2026-12-17** with **Grok CLI 2.0.21**, that check printed server
`inline:openbrain` and token keys `access_token`, `expires_in`, `id_token`,
`refresh_token`, `scope`, and `token_type`. `scope` was `openid offline_access`,
`refresh_present` was `true`, and `expires_in` was `86400` (the access token's
lifetime, not the refresh token's). That is the stored grant. It does not by
itself prove that a later expiry renews without a browser. For that, wait until
the access token has expired, leave the refresh token in place, call a read-only
tool again, and confirm a `sertft` event in Auth0 **Monitoring → Logs**, as
described in
[codex-oauth-client.md](codex-oauth-client.md#restart-and-refresh-verification).
Leave that file in place for the renewal check. Do not delete `mcp-auth.json`,
and do not remove the server (`x` in `/mcps`, then `y`, or
`grok mcp remove openbrain`). `grok logout` and `/logout` sign the Grok account
out. This guide did not test whether they also remove the MCP token file.

## Skill installation and MCP permissions

Grok loads user skills from `~/.grok/skills/<name>/`. Install the session
workflow as a symlink rather than a copy:

```bash
mkdir -p ~/.grok/skills
ln -s /path/to/ob1-selfhosted/skills/session-tracker \
  ~/.grok/skills/session-tracker
```

Adjust the source path to your `ob1-selfhosted` checkout. See
[`skills/session-tracker/SKILL.md`](../skills/session-tracker/SKILL.md) for the
usage contract. The 2.0.21 smoke test called the MCP tools directly and did not
separately check that this symlink was discovered.

Grok names each MCP tool `server__tool`. The server marks seven Open Brain tools
as writes (`readOnlyHint: false`): `openbrain__capture_thought`,
`openbrain__update_thought`, `openbrain__move_thought`,
`openbrain__forget_thought`, `openbrain__restore_thought`,
`openbrain__session_capture`, and `openbrain__session_update_status`. It marks
three of those destructive (`destructiveHint: true`): `update_thought`,
`move_thought`, and `forget_thought`. The 2.0.21 user guide matches those names
with `MCPTool(...)` in `~/.grok/config.toml`. It also accepts the Claude
spelling `mcp__openbrain__update_thought`. Antigravity's
`mcp(openbrain/update_thought)` form is not a Grok rule. With no mode set, a
2.0.21 TUI session starts in Auto-review when that feature is on, and in ask
when it is off. Neither is a substitute for a rule on these tools. `deny` blocks
the call. `ask` prompts. In the ordinary pipeline a remembered grant can satisfy
an `ask` rule instead of prompting again. The 2.0.21 user guide says
always-approve still applies `deny`, does not consult remembered grants, and
does not prompt for an `ask` rule on a non-shell tool, which is what an MCP tool
is. On the daemon route, under always-approve, a shell `ask` rule can still
prompt. `deny` is the block that still applies either way. The same guide says
permission rules are read once, when a session starts, and a change applies to
the next session. Ask before the three destructive thought tools, and also
before `openbrain__session_capture` and `openbrain__session_update_status`, so
each session save stays a step you run on purpose. Do not `deny`
`session_capture` when the smoke test must run it: `deny` disables the call,
while `ask` prompts. `capture_thought` and `restore_thought` stay ungated until
you add rules for them. This guide read the rule spelling, the remembered-grant
step, and the always-approve short-circuit from the 2.0.21 user guide. It did
not execute a blocked call or a prompt.

```toml
[permission]
ask = [
  "MCPTool(openbrain__update_thought)",
  "MCPTool(openbrain__move_thought)",
  "MCPTool(openbrain__forget_thought)",
  "MCPTool(openbrain__session_capture)",
  "MCPTool(openbrain__session_update_status)",
]
```

## Smoke test and provenance

1. In a new Grok session, run read-only `session_list` and `thought_stats`.
   Permission rules are read once, when that session starts. Pressing `r` in
   `/mcps` refreshes the server list and does not reload them.
2. Follow the staged `session_capture` round-trip (create, record the returned
   integer `id`, look up, update with the same `id`) in
   [codex-oauth-client.md](codex-oauth-client.md#smoke-test-and-staged-session-import).

Server-side provenance stamps `source = 'funnel'` (the authentication-door label
for a verified OAuth user token, even when traffic reaches Caddy over the
`@tailnet` branch) and `source_node` to the verified JWT subject. The read-only
SQL check and Caddy log path discrimination are in
[codex-oauth-client.md](codex-oauth-client.md#smoke-test-and-staged-session-import).

## Troubleshooting

- **Auth0 shows `Oops!, something went wrong`** — inspect **Monitoring → Logs**
  for the real event (Open Redirect Protection hides the error in the browser).
  - `Callback URL mismatch`: the Allowed Callback URL must be exactly
    `http://127.0.0.1:<callbackPort>/callback`. `localhost` does not match
    `127.0.0.1`. Also read `redirect_uri` in the authorization URL. A session
    that was already running when you set `callbackPort` can still pick a free
    port. Start a new session and sign in again before changing Auth0.
  - `no connections enabled for the client`: enable your intended login
    connection on the Native application's **Connections** tab.
  - Missing client grant under `require_client_grant`: add a **User-Delegated
    Access grant** for the Native application on the Open Brain API
    ([auth0-setup-dangers.md](auth0-setup-dangers.md), check 5).
- **Auth0 log says `Missing required parameter: response_type` with `qs: {}`** —
  the browser opened only the tenant URL because a line-wrapped copy dropped the
  query string. Press `s` on the sign-in panel and copy that single line. Do not
  paste the URL into chat.
- **The browser never returns to the sign-in panel** — the page was opened on a
  machine whose `127.0.0.1` is not the Grok host. Open it in a browser on that
  host, or forward `callbackPort` to the host before opening the URL. The panel
  has to stay open; it is the process listening for the callback.
- **`Address already in use`** — something else holds `127.0.0.1:4323`. Stop it,
  or choose another `callbackPort` and register that exact callback.
- **Browser login succeeds but MCP returns `401`** — confirm **Resource
  Parameter Compatibility Profile** is enabled, the protected-resource
  `resource` equals the Auth0 API Identifier byte-for-byte, and the user's `sub`
  has an active admission row via `subject-admin`
  ([oauth-subjects.md](oauth-subjects.md)).
- **`grok mcp doctor` still says `needs sign-in`** — expected on 2.0.21 after a
  successful `/mcps` sign-in. Doctor does not read the background service's
  sign-ins and tells you to sign in from `/mcps`. A successful tool call in that
  session is the check. The token file above is the record of that sign-in.
- **No `refresh_token`** — the stored scope is missing `offline_access`, the API
  does not allow offline access, or the application does not allow the
  refresh-token grant. Fix those, sign in again, and re-run the keys-only check.
  Do not add `scopes_supported` to Open Brain's metadata to force a scope list.
  Other clients depend on that field staying omitted per RFC 9728.
- **`openbrain` does not appear in `/mcps`** — press `r`, or start a new
  session. A session that started before the config edit keeps its previous
  server list.
